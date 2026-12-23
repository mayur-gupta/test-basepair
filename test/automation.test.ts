import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { Engine } from '../server/engine.ts';
import { defaultHandlers, RESULT_LIMIT_BYTES } from '../server/handlers.ts';
import { Scheduler } from '../server/scheduler.ts';
import { Secrets } from '../server/secrets.ts';
import { Store } from '../server/store.ts';
import { nextCronTime, parseCron } from '../shared/cron.ts';
import { ExpressionError, renderText, validateExpressions, type Scope } from '../shared/expressions.ts';
import type { HttpConfig, RunDetail, TaskDefinition } from '../shared/types.ts';

const http = (id: string, dependsOn: string[], config: Partial<HttpConfig>, retries = 0): TaskDefinition => ({
  id,
  type: 'http',
  config: { url: 'https://example.test/', method: 'GET', headers: {}, body: null, expectedStatus: [], ...config },
  dependsOn,
  retries,
  timeoutMs: 5000,
});
const byId = (run: RunDetail, id: string) => run.tasks.find((t) => t.taskId === id)!;
const utc = (text: string) => Date.parse(`${text}:00Z`);
const iso = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString().slice(0, 16));

// ---- cron ---------------------------------------------------------------

test('cron: rejects malformed expressions with a reason', () => {
  for (const bad of ['', '* * * *', '* * * * * *', '61 * * * *', '*/0 * * * *', '5-1 * * * *', '* 24 * * *', '* * * 13 *', '* * * * 8', 'a * * * *']) {
    assert.throws(() => parseCron(bad), Error, bad);
  }
  // Numbers are plain digits, and a step has to fit inside the field.
  for (const bad of ['*/1e1 * * * *', '*/0x5 * * * *', '*/ * * * *', '*/-5 * * * *', '*/1.5 * * * *', '*/61 * * * *', '*/60 * * * *', '0 */24 * * *', '0 0 */31 * *', '0 0 * */12 *', '0 0 * * */7']) {
    assert.throws(() => parseCron(bad), /step after "\/"/, bad);
  }
  assert.throws(() => parseCron('*/61 * * * *'), /59 at most for the minute/);
  // Half a range is named as such, not reported as an empty number.
  for (const bad of ['5- * * * *', '-5 * * * *', '0 0 * * MON-']) {
    assert.throws(() => parseCron(bad), /is not a complete range/, bad);
  }
  assert.throws(() => parseCron('5- * * * *'), /^Error: "5-" is not a complete range/);
  assert.deepEqual([...parseCron('*/59 0-23/23 1/30 */11 */6').minute], [0, 59], 'the largest step still gives two values');
  assert.deepEqual([...parseCron('*/20 * * * *').minute], [0, 20, 40]);
  assert.deepEqual([...parseCron('0 0 * * 7').dayOfWeek], [0], '7 means Sunday');
  assert.deepEqual([...parseCron('0 0 * JAN,MAR MON-WED').dayOfWeek], [1, 2, 3]);
});

test('cron: finds the next run in the given time zone', () => {
  const from = utc('2026-01-01T00:00');
  assert.equal(iso(nextCronTime('0 2 * * *', 'UTC', from)), '2026-01-01T02:00');
  // 00:00 UTC is 05:30 in India, so 02:00 there has passed; the next one is 20:30 UTC.
  assert.equal(iso(nextCronTime('0 2 * * *', 'Asia/Kolkata', from)), '2026-01-01T20:30');
  // Saturday noon UTC: the next weekday slot is Monday 09:00 in New York (14:00 UTC).
  assert.equal(iso(nextCronTime('*/15 9-17 * * MON-FRI', 'America/New_York', utc('2026-01-03T12:00'))), '2026-01-05T14:00');
  // Strictly after: asking at a matching minute gives the following one.
  assert.equal(iso(nextCronTime('*/15 * * * *', 'UTC', utc('2026-01-01T00:15'))), '2026-01-01T00:30');
});

test('cron: day-of-month and day-of-week combine as "either", and impossible dates never run', () => {
  // The 13th or any Friday: from Sunday 1 Feb 2026, the first is Friday the 6th.
  assert.equal(iso(nextCronTime('0 0 13 * FRI', 'UTC', utc('2026-02-01T00:00'))), '2026-02-06T00:00');
  assert.equal(iso(nextCronTime('0 0 29 2 *', 'UTC', utc('2026-01-01T00:00'))), '2028-02-29T00:00');
  assert.equal(nextCronTime('0 0 31 2 *', 'UTC', utc('2026-01-01T00:00')), null);
});

test('cron: a time skipped by the clocks going forward runs the next day', () => {
  // In Berlin, 02:30 on 29 March 2026 does not exist.
  assert.equal(iso(nextCronTime('30 2 * * *', 'Europe/Berlin', utc('2026-03-28T12:00'))), '2026-03-30T00:30');
});

test('cron: the day after the clocks go forward is not skipped', () => {
  // New York went forward on Sunday 14 March 2027, a 23-hour day. Midnight on
  // Monday the 15th is an ordinary time (04:00 UTC) and has to run.
  assert.equal(iso(nextCronTime('0 0 * * 1', 'America/New_York', utc('2027-03-08T06:00'))), '2027-03-15T04:00');
  assert.equal(iso(nextCronTime('0 0 * * 1-5', 'America/New_York', utc('2027-03-12T12:00'))), '2027-03-15T04:00');
  assert.equal(iso(nextCronTime('30 0 15 3 *', 'America/New_York', utc('2027-03-01T12:00'))), '2027-03-15T04:30');
  // Berlin went forward on Sunday 28 March 2027; Monday 00:00 there is 22:00 UTC on Sunday.
  assert.equal(iso(nextCronTime('0 0 * * 1', 'Europe/Berlin', utc('2027-03-22T00:00'))), '2027-03-28T22:00');
  // Every midnight across the change, none missing and none doubled.
  const midnights: Array<string | null> = [];
  for (let t: number | null = utc('2027-03-12T12:00'); midnights.length < 4 && t !== null; ) {
    t = nextCronTime('0 0 * * *', 'America/New_York', t);
    midnights.push(iso(t));
  }
  assert.deepEqual(midnights, ['2027-03-13T05:00', '2027-03-14T05:00', '2027-03-15T04:00', '2027-03-16T04:00']);
});

test('cron: when the clocks go back, the next day starts on time and a repeated time runs twice', () => {
  // New York went back on Sunday 7 November 2027, a 25-hour day.
  assert.equal(iso(nextCronTime('0 0 * * 1', 'America/New_York', utc('2027-11-05T12:00'))), '2027-11-08T05:00');
  assert.equal(iso(nextCronTime('0 0 8 11 *', 'America/New_York', utc('2027-11-07T03:00'))), '2027-11-08T05:00');
  // 01:30 happens twice that night: once at 05:30 UTC and again at 06:30 UTC.
  const first = nextCronTime('30 1 * * *', 'America/New_York', utc('2027-11-07T00:00'))!;
  assert.equal(iso(first), '2027-11-07T05:30');
  assert.equal(iso(nextCronTime('30 1 * * *', 'America/New_York', first)), '2027-11-07T06:30');
});

test('cron: a day that starts at 01:00 skips its midnight run only', () => {
  // Cairo goes forward at midnight: Friday 30 April 2027 starts at 01:00 (22:00 UTC the day before).
  assert.equal(iso(nextCronTime('0 0 * * *', 'Africa/Cairo', utc('2027-04-29T12:00'))), '2027-04-30T21:00', 'the next real midnight is 1 May');
  assert.equal(iso(nextCronTime('30 1 * * *', 'Africa/Cairo', utc('2027-04-29T12:00'))), '2027-04-29T22:30', '01:30 on the 30th still runs');
  assert.equal(iso(nextCronTime('0 1 30 4 *', 'Africa/Cairo', utc('2027-04-01T00:00'))), '2027-04-29T22:00', 'the first minute of the short day');
});

test('scheduler: a cron schedule fires at its time and moves to the next one', async () => {
  const store = new Store(':memory:');
  let now = utc('2026-01-01T00:00');
  const engine = new Engine(store, { simulate: async () => {} }, { now: () => now });
  const scheduler = new Scheduler(store, engine, () => {}, () => now);
  const pipeline = store.createPipeline('p', [{ id: 'a', type: 'simulate', config: { durationMs: 0, failureRate: 0 }, dependsOn: [], retries: 0, timeoutMs: 1000 }], now);

  scheduler.setSchedule(pipeline.id, { everySeconds: null, cron: '0 2 * * *', timeZone: 'Asia/Kolkata' });
  assert.equal(iso(store.getPipeline(pipeline.id)!.schedule!.nextRunAt), '2026-01-01T20:30');

  now = utc('2026-01-01T20:29');
  scheduler.tick();
  assert.equal(store.listRuns(pipeline.id).length, 0);

  now = utc('2026-01-01T20:30');
  scheduler.tick();
  await engine.whenIdle();
  assert.equal(store.listRuns(pipeline.id)[0].trigger, 'schedule');
  const schedule = store.getPipeline(pipeline.id)!.schedule!;
  assert.equal(iso(schedule.nextRunAt), '2026-01-02T20:30');
  assert.deepEqual([schedule.cron, schedule.timeZone, schedule.everySeconds], ['0 2 * * *', 'Asia/Kolkata', null]);
});

// ---- expressions --------------------------------------------------------

test('expressions: a task may only use the output of tasks that run before it', () => {
  const tasks = [
    http('a', [], {}),
    http('b', ['a'], {}),
    http('c', ['b'], { url: 'https://x.test/{{tasks.a.output.id}}', body: '{{tasks.b.output}}' }),
    http('side', [], { url: 'https://x.test/{{tasks.a.output}}' }),
    http('self', [], { headers: { X: '{{tasks.self.output}}' } }),
    http('typo', [], { body: '{{task.a.output}} {{tasks.nope.output}} {{secrets.9bad}} {{run.id | upper}}' }),
    http('fine', [], { body: '{{secrets.API_KEY}} {{trigger.body.order.id}} {{run.number}} {{trigger.body | json}}' }),
  ];
  const problems = validateExpressions(tasks);
  assert.equal(problems.filter((p) => p.startsWith('Task "c"')).length, 0, 'indirect upstream is allowed');
  assert.match(problems.find((p) => p.startsWith('Task "side"'))!, /does not run before it/);
  assert.match(problems.find((p) => p.startsWith('Task "self"'))!, /own output/);
  assert.equal(problems.filter((p) => p.startsWith('Task "typo"')).length, 1, 'reports the first bad expression in a field');
  assert.equal(problems.filter((p) => p.startsWith('Task "fine"')).length, 0);
});

test('expressions: only HTTP request tasks have output to use', () => {
  const work = { id: 'work', type: 'simulate', dependsOn: [], config: { durationMs: 1, failureRate: 0 } };
  const problems = validateExpressions([work, http('fetch', [], {}), http('send', ['work', 'fetch'], { body: '{{tasks.work.output}} {{tasks.fetch.output}}' })]);
  assert.equal(problems.length, 1);
  assert.match(problems[0], /^Task "send": \{\{tasks\.work\.output\}\}.*only HTTP request tasks produce output/);
});

test('expressions: only the data itself can be reached, never what JavaScript adds to it', () => {
  const scope: Scope = {
    taskIds: ['list'],
    taskOutput: () => '[{"id":1,"toString":"mine","__proto__":{"x":2}},"text"]',
    triggerBody: { order: { id: 'o-1' }, items: ['a', 'b'] },
    secret: () => null,
    run: { id: 'r', number: 1 },
  };
  const render = (text: string) => renderText(text, scope, new Set());
  for (const [text, key] of [
    ['{{tasks.list.output.1.toString}}', 'toString'],
    ['{{tasks.list.output.0.constructor}}', 'constructor'],
    ['{{tasks.list.output.constructor | json}}', 'constructor'],
    ['{{tasks.list.output.length}}', 'length'],
    ['{{tasks.list.output.2}}', '2'],
    ['{{tasks.list.output.01}}', '01'],
    ['{{tasks.list.output.-1}}', '-1'],
    ['{{tasks.list.output.1.length}}', 'length'],
    ['{{tasks.list.output.0.id.toFixed}}', 'toFixed'],
    ['{{tasks.list.output.0.missing}}', 'missing'],
    ['{{trigger.body.constructor.name}}', 'constructor'],
    ['{{trigger.body.order.hasOwnProperty | json}}', 'hasOwnProperty'],
    ['{{trigger.body.order.__proto__}}', '__proto__'],
    ['{{trigger.body.items.length}}', 'length'],
  ]) {
    assert.throws(() => render(text), (err: Error) => err instanceof ExpressionError && err.message.includes(`there is nothing at "${key}"`), text);
  }
  // Fields that merely share a name with something built in are still data.
  assert.equal(render('{{tasks.list.output.0.toString}} {{tasks.list.output.0.id}} {{tasks.list.output.1}}'), 'mine 1 text');
  assert.equal(render('{{tasks.list.output.0.__proto__ | json}}'), '{"x":2}');
  assert.equal(render('{{trigger.body.items.1}} {{trigger.body.order | json}}'), 'b {"id":"o-1"}');
  // A value JSON cannot write is refused, not silently dropped.
  assert.throws(() => renderText('{{trigger.body | json}}', { ...scope, triggerBody: () => {} }, new Set()), /cannot be written as JSON/);
});

test('expressions: outputs, webhook payload, run details and secrets are filled in when the task runs', async () => {
  const store = new Store(':memory:');
  const secrets = new Secrets(store, randomBytes(32));
  secrets.set('TOKEN', 'tok-12345');
  const seen: Record<string, HttpConfig> = {};
  const engine = new Engine(
    store,
    {
      http: async (config: HttpConfig) => {
        const id = new URL(config.url).hostname.split('.')[0];
        seen[id] = config;
        return { summary: 'ok', result: id === 'user' ? '{"id":7,"name":"Ada \\"L\\"","tags":["x","y"]}' : 'plain text' };
      },
    },
    { resolveSecret: (name) => secrets.resolve(name) },
  );
  const pipeline = store.createPipeline(
    'p',
    [
      http('user', [], { url: 'https://user.test/' }),
      http('my.note', [], { url: 'https://note.test/' }),
      http('send', ['user', 'my.note'], {
        url: 'https://send.test/users/{{tasks.user.output.id}}?tag={{tasks.user.output.tags.1}}',
        method: 'POST',
        headers: { Authorization: 'Bearer {{secrets.TOKEN}}' },
        body: '{"name": {{tasks.user.output.name | json}}, "note": "{{tasks.my.note.output}}", "order": {{trigger.body.order | json}}, "run": {{run.number}}}',
      }),
    ],
    Date.now(),
  );
  const run = engine.enqueue(pipeline.id, 'webhook', { order: { id: 'o-1', qty: 2 } })!;
  await engine.whenIdle();

  assert.equal(store.getRun(run.id)!.status, 'succeeded');
  assert.equal(seen.send.url, 'https://send.test/users/7?tag=y');
  assert.equal(seen.send.headers.Authorization, 'Bearer tok-12345');
  assert.deepEqual(JSON.parse(seen.send.body!), { name: 'Ada "L"', note: 'plain text', order: { id: 'o-1', qty: 2 }, run: 1 });
  assert.equal(byId(store.getRun(run.id)!, 'user').result, '{"id":7,"name":"Ada \\"L\\"","tags":["x","y"]}');
  // The run keeps the definition as written, never the secret's value.
  assert.ok(!JSON.stringify(store.getRun(run.id)).includes('tok-12345'));
});

test('expressions: a value that does not exist fails the task at once, without using retries', async () => {
  const store = new Store(':memory:');
  let calls = 0;
  const engine = new Engine(
    store,
    {
      http: async () => {
        calls++;
        return { summary: 'ok', result: 'plain text' };
      },
    },
    { retryBaseDelayMs: 1 },
  );
  const cases: Array<[Partial<HttpConfig>, RegExp]> = [
    [{ body: '{{trigger.body.id}}' }, /not started by a webhook/],
    [{ body: '{{secrets.MISSING}}' }, /no secret named "MISSING"/],
    [{ body: '{{tasks.first.output.id}}' }, /not JSON/],
  ];
  for (const [config, message] of cases) {
    const pipeline = store.createPipeline('p', [http('first', [], {}), http('second', ['first'], config, 3)], Date.now());
    const run = engine.enqueue(pipeline.id)!;
    await engine.whenIdle();
    const second = byId(store.getRun(run.id)!, 'second');
    assert.equal(second.status, 'failed');
    assert.match(second.error!, message);
    assert.equal(second.attemptLog.length, 1, 'not retried');
  }
  assert.equal(calls, cases.length, 'only the first task of each run was called');
});

test('secrets: values are encrypted at rest and removed from anything a task reports', async () => {
  const store = new Store(':memory:');
  const key = randomBytes(32);
  const secrets = new Secrets(store, key);
  secrets.set('API_KEY', 'sk-very-secret');
  assert.ok(!store.getSecret('API_KEY')!.includes('sk-very-secret'));
  assert.deepEqual(
    secrets.list().map((s) => s.name),
    ['API_KEY'],
  );
  assert.equal(new Secrets(store, key).resolve('API_KEY'), 'sk-very-secret');
  assert.throws(() => new Secrets(store, randomBytes(32)).resolve('API_KEY'), /could not be decrypted/);
  assert.equal(secrets.resolve('NOPE'), null);

  const engine = new Engine(
    store,
    {
      http: async (config: HttpConfig) => {
        if (config.method === 'POST') throw new Error(`rejected key ${config.headers.Key}`);
        return { summary: `sent ${config.headers.Key}`, result: `{"echo":"${config.headers.Key}"}` };
      },
    },
    { resolveSecret: (name) => secrets.resolve(name) },
  );
  const pipeline = store.createPipeline(
    'p',
    [http('ok', [], { headers: { Key: '{{secrets.API_KEY}}' } }), http('bad', [], { method: 'POST', headers: { Key: '{{secrets.API_KEY}}' } })],
    Date.now(),
  );
  const run = engine.enqueue(pipeline.id)!;
  await engine.whenIdle();
  const stored = JSON.stringify(store.getRun(run.id));
  assert.ok(!stored.includes('sk-very-secret'), 'the value is in no output, result or error');
  assert.match(byId(store.getRun(run.id)!, 'ok').output!, /sent ••••••/);
  assert.match(byId(store.getRun(run.id)!, 'bad').error!, /rejected key ••••••/);
  assert.equal(secrets.delete('API_KEY'), true);
  assert.equal(secrets.delete('API_KEY'), false);
});

// ---- the real HTTP task against a local server --------------------------

const target = createServer((req, res) => {
  let body = '';
  req.on('data', (chunk) => (body += chunk));
  req.on('end', () => {
    const url = new URL(req.url!, 'http://localhost');
    if (url.pathname === '/user') {
      res.setHeader('content-type', 'application/json');
      return res.end('{"id":42,"name":"Ada"}');
    }
    if (url.pathname === '/big') return res.end('x'.repeat(RESULT_LIMIT_BYTES * 3));
    if (url.pathname.startsWith('/status/')) {
      res.statusCode = Number(url.pathname.split('/')[2]);
      return res.end('no such thing');
    }
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ method: req.method, path: url.pathname + url.search, headers: req.headers, body }));
  });
});
let base = '';
before(async () => {
  await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(target.address() as AddressInfo).port}`;
});
after(() => target.close());

test('http task: sends method, headers and body, and passes the response to the next task', async () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, defaultHandlers);
  const pipeline = store.createPipeline(
    'p',
    [
      http('user', [], { url: `${base}/user` }),
      http('update', ['user'], {
        url: `${base}/users/{{tasks.user.output.id}}`,
        method: 'PUT',
        headers: { 'X-Trace': 'run-{{run.number}}' },
        body: '{"name": {{tasks.user.output.name | json}}}',
      }),
      http('remove', ['update'], { url: `${base}/items/1`, method: 'DELETE' }),
    ],
    Date.now(),
  );
  const run = engine.enqueue(pipeline.id)!;
  await engine.whenIdle();
  const result = store.getRun(run.id)!;
  assert.equal(result.status, 'succeeded', byId(result, 'update').error ?? '');

  const received = JSON.parse(byId(result, 'update').result!);
  assert.equal(received.method, 'PUT');
  assert.equal(received.path, '/users/42');
  assert.equal(received.headers['x-trace'], 'run-1');
  assert.equal(received.headers['content-type'], 'application/json', 'a JSON-looking body is labelled as JSON');
  assert.equal(received.body, '{"name": "Ada"}');
  assert.match(byId(result, 'update').output!, /^200 OK, \d+ bytes$/);
  assert.equal(JSON.parse(byId(result, 'remove').result!).method, 'DELETE');
});

test('http task: expected status, error detail and the size limit', async () => {
  const store = new Store(':memory:');
  const engine = new Engine(store, defaultHandlers);
  const pipeline = store.createPipeline(
    'p',
    [
      http('missing', [], { url: `${base}/status/404` }),
      http('missing_is_fine', [], { url: `${base}/status/404`, expectedStatus: [200, 404] }),
      http('wrong', [], { url: `${base}/user`, expectedStatus: [201] }),
      http('big', [], { url: `${base}/big` }),
      http('not_http', [], { url: '{{run.id}}' }),
    ],
    Date.now(),
  );
  const run = engine.enqueue(pipeline.id)!;
  await engine.whenIdle();
  const result = store.getRun(run.id)!;

  assert.match(byId(result, 'missing').error!, /responded 404 Not Found: no such thing/);
  assert.equal(byId(result, 'missing_is_fine').status, 'succeeded');
  assert.match(byId(result, 'wrong').error!, /responded 200 OK \(expected 201\)/);
  assert.equal(byId(result, 'big').status, 'succeeded');
  assert.equal(byId(result, 'big').result!.length, RESULT_LIMIT_BYTES);
  assert.match(byId(result, 'big').output!, /only the first 64 KB kept/);
  assert.match(byId(result, 'not_http').error!, /is not an http\(s\) address/);
});
