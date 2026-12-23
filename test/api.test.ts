import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { createApp, EventHub } from '../server/app.ts';
import { Engine } from '../server/engine.ts';
import { sleep } from '../server/handlers.ts';
import { randomBytes } from 'node:crypto';
import { Scheduler } from '../server/scheduler.ts';
import { Secrets } from '../server/secrets.ts';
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
const server = createApp(store, engine, hub, scheduler, new Secrets(store, randomBytes(32))).listen(0);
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

const httpTask = (id: string, dependsOn: string[], config: Record<string, unknown>) => ({ id, type: 'http', dependsOn, config });

test('unknown fields and misplaced expressions are rejected, not ignored', async () => {
  const extraTop = await call('POST', '/pipelines', { name: 'x', tasks: [sim('a')], schedule: '0 2 * * *' });
  assert.equal(extraTop.status, 400);
  const extraConfig = await call('POST', '/pipelines', { name: 'x', tasks: [httpTask('a', [], { url: 'https://x.test', auth: 'abc' })] });
  assert.equal(extraConfig.status, 400);
  const getBody = await call('POST', '/pipelines', { name: 'x', tasks: [httpTask('a', [], { url: 'https://x.test', body: 'hi' })] });
  assert.match(getBody.body.details[0], /GET request cannot have a body/);

  const notUpstream = await call('POST', '/pipelines', {
    name: 'x',
    tasks: [httpTask('a', [], { url: 'https://x.test' }), httpTask('b', [], { url: 'https://x.test/{{tasks.a.output.id}}' })],
  });
  assert.equal(notUpstream.status, 400);
  assert.match(notUpstream.body.details[0], /does not run before it/);

  const noOutput = await call('POST', '/pipelines', {
    name: 'x',
    tasks: [sim('a'), httpTask('b', ['a'], { url: 'https://x.test/{{tasks.a.output}}' })],
  });
  assert.equal(noOutput.status, 400);
  assert.match(noOutput.body.details[0], /only HTTP request tasks produce output/);

  const ok = await call('POST', '/pipelines', {
    name: 'x',
    tasks: [
      httpTask('a', [], { url: 'https://x.test' }),
      httpTask('b', ['a'], {
        url: 'https://{{secrets.HOST}}/{{tasks.a.output.id}}',
        method: 'POST',
        headers: { Authorization: 'Bearer {{secrets.TOKEN}}' },
        body: '{"id": {{trigger.body.id | json}}}',
        expectedStatus: [200, 201],
      }),
    ],
  });
  assert.equal(ok.status, 201);
  assert.deepEqual(ok.body.tasks[0].config, { url: 'https://x.test', method: 'GET', headers: {}, body: null, expectedStatus: [] });
});

test('requests the server cannot read are answered as the client\'s mistake, without internals', async () => {
  const logged: unknown[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => void logged.push(args);
  try {
    const badPath = await call('GET', '/pipelines/%E0%A4%A');
    assert.equal(badPath.status, 400);
    assert.deepEqual(badPath.body, { error: 'The address of this request is not valid.' });

    const tooBig = await call('POST', '/pipelines', { name: 'x'.repeat(2_000_000), tasks: [sim('a')] });
    assert.equal(tooBig.status, 413);
    assert.match(tooBig.body.error, /too large \(1 MB at most\)/);

    const encoded = await fetch(`${base}/pipelines`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Encoding': 'made-up' }, body: '{}' });
    assert.equal(encoded.status, 415);
    assert.deepEqual(await encoded.json(), { error: 'The request could not be read.' });
  } finally {
    console.error = original;
  }
  assert.deepEqual(logged, [], 'client mistakes are not logged as server errors');
});

test('webhook: enable, trigger with a payload, regenerate, disable', async () => {
  const { body: pipeline } = await call('POST', '/pipelines', { name: 'Hook', tasks: [sim('a')] });
  assert.equal(pipeline.webhookToken, null);

  const enabled = await call('PUT', `/pipelines/${pipeline.id}/webhook`, { enabled: true });
  const token = enabled.body.webhookToken;
  assert.ok(token.length >= 32);
  assert.equal((await call('PUT', `/pipelines/${pipeline.id}/webhook`, { enabled: true })).body.webhookToken, token, 'enabling twice keeps the URL');

  const fired = await call('POST', `/hooks/${token}`, { order: { id: 'o-9' } });
  assert.equal(fired.status, 202);
  await engine.whenIdle();
  const run = (await call('GET', `/runs/${fired.body.runId}`)).body;
  assert.equal(run.trigger, 'webhook');
  assert.equal(run.pipelineId, pipeline.id);
  assert.deepEqual(run.triggerBody, { order: { id: 'o-9' } });

  // No body at all is fine too.
  const empty = await fetch(`${base}/hooks/${token}`, { method: 'POST' });
  assert.equal(empty.status, 202);
  await engine.whenIdle();
  const tooBig = await call('POST', `/hooks/${token}`, { big: 'x'.repeat(70_000) });
  assert.equal(tooBig.status, 413);
  assert.match(tooBig.body.error, /64 KB at most/);
  // The limit is in bytes: 40,000 "€" are about 120 KB, while 20,000 fit.
  assert.equal((await call('POST', `/hooks/${token}`, { text: '€'.repeat(40_000) })).status, 413);
  assert.equal((await call('POST', `/hooks/${token}`, { text: '€'.repeat(20_000) })).status, 202);
  await engine.whenIdle();
  // Far past the limit the body is not even read, and the answer is the same.
  const huge = await call('POST', `/hooks/${token}`, { big: 'x'.repeat(2_000_000) });
  assert.equal(huge.status, 413);
  assert.equal(huge.body.error, tooBig.body.error);
  assert.equal((await call('POST', '/hooks/not-a-real-token')).status, 404);

  const regenerated = await call('PUT', `/pipelines/${pipeline.id}/webhook`, { enabled: true, regenerate: true });
  assert.notEqual(regenerated.body.webhookToken, token);
  assert.equal((await call('POST', `/hooks/${token}`)).status, 404, 'the old URL stops working');

  const disabled = await call('PUT', `/pipelines/${pipeline.id}/webhook`, { enabled: false });
  assert.equal(disabled.body.webhookToken, null);
  assert.equal((await call('POST', `/hooks/${regenerated.body.webhookToken}`)).status, 404);
  assert.equal((await call('PUT', `/pipelines/${pipeline.id}/webhook`, { enabled: 'yes' })).status, 400);
  assert.equal((await call('PUT', '/pipelines/nope/webhook', { enabled: true })).status, 404);
});

test('secrets: can be written, listed by name and deleted, but never read back', async () => {
  assert.equal((await call('PUT', '/secrets/API_KEY', { value: 'sk-test-123' })).status, 204);
  assert.equal((await call('PUT', '/secrets/API_KEY', { value: 'sk-test-456' })).status, 204, 'replacing is allowed');
  const list = await call('GET', '/secrets');
  assert.deepEqual(Object.keys(list.body[0]).sort(), ['name', 'readable', 'updatedAt']);
  assert.ok(!JSON.stringify(list.body).includes('sk-test'));
  assert.equal((await call('GET', '/secrets/API_KEY')).status, 404, 'there is no endpoint that returns a value');

  for (const [name, body] of [
    ['9starts-with-digit', { value: 'x' }],
    ['has-dash', { value: 'x' }],
    ['EMPTY', { value: '' }],
    ['NO_VALUE', {}],
    ['EXTRA', { value: 'x', note: 'y' }],
  ] as const) {
    assert.equal((await call('PUT', `/secrets/${name}`, body)).status, 400, name);
  }
  assert.equal((await call('DELETE', '/secrets/API_KEY')).status, 204);
  assert.equal((await call('DELETE', '/secrets/API_KEY')).status, 404);
});

test('secrets: the list says which ones the current key can no longer read', async () => {
  await call('PUT', '/secrets/CURRENT', { value: 'fresh' });
  // Saved under another key, as after SECRETS_KEY changed or the key file was lost.
  new Secrets(store, randomBytes(32)).set('STALE', 'old-value');
  const { body } = await call('GET', '/secrets');
  const readable = Object.fromEntries(body.map((s: any) => [s.name, s.readable]));
  assert.deepEqual(readable, { CURRENT: true, STALE: false });
  assert.ok(!JSON.stringify(body).includes('old-value'));

  // Saving it again under the current key fixes it.
  await call('PUT', '/secrets/STALE', { value: 'new-value' });
  assert.equal((await call('GET', '/secrets')).body.find((s: any) => s.name === 'STALE').readable, true);
  for (const name of ['CURRENT', 'STALE']) await call('DELETE', `/secrets/${name}`);
});

test('schedule: cron with a time zone', async () => {
  const { body: pipeline } = await call('POST', '/pipelines', { name: 'Cron', tasks: [sim('a')] });
  const on = await call('PUT', `/pipelines/${pipeline.id}/schedule`, { cron: '0  2 * * *', timeZone: 'Asia/Kolkata' });
  assert.equal(on.status, 200);
  assert.deepEqual([on.body.schedule.cron, on.body.schedule.timeZone, on.body.schedule.everySeconds], ['0 2 * * *', 'Asia/Kolkata', null]);
  const next = new Date(on.body.schedule.nextRunAt);
  assert.deepEqual([next.getUTCHours(), next.getUTCMinutes()], [20, 30], '02:00 in India is 20:30 UTC');
  assert.ok(next.getTime() > Date.now());

  const defaulted = await call('PUT', `/pipelines/${pipeline.id}/schedule`, { cron: '*/5 * * * *' });
  assert.ok(defaulted.body.schedule.timeZone, 'falls back to the server time zone');

  for (const bad of [
    { cron: 'every day' },
    { cron: '0 2 * * *', timeZone: 'Mars/Olympus' },
    { cron: '0 0 31 2 *' },
    { cron: '0 2 * * *', everySeconds: 60 },
    { at: '02:00' },
  ]) {
    assert.equal((await call('PUT', `/pipelines/${pipeline.id}/schedule`, bad)).status, 400, JSON.stringify(bad));
  }
  assert.equal((await call('PUT', `/pipelines/${pipeline.id}/schedule`, { everySeconds: null })).body.schedule, null);
});
