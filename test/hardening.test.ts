// Things a normal run never shows: who may call the API, what happens to a
// secret that comes back in another form or cut in two, and data that this
// version cannot read.

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { createApp, EventHub } from '../server/app.ts';
import { Engine, redactSecrets } from '../server/engine.ts';
import { defaultHandlers, RESULT_LIMIT_BYTES } from '../server/handlers.ts';
import { Scheduler } from '../server/scheduler.ts';
import { Secrets } from '../server/secrets.ts';
import { Store } from '../server/store.ts';
import { parseCron } from '../shared/cron.ts';
import type { HttpConfig, TaskDefinition } from '../shared/types.ts';

// ---- who may call the API ------------------------------------------------

const store = new Store(':memory:');
const engine = new Engine(store, { simulate: async () => 'done' });
const hub = new EventHub();
const scheduler = new Scheduler(store, engine, () => {});
const server = createApp(store, engine, hub, scheduler, new Secrets(store, randomBytes(32)), {
  allowedHosts: ['localhost', '127.0.0.1', '[::1]', 'runner.example'],
}).listen(0, '127.0.0.1');
let port = 0;

before(async () => {
  if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
  port = (server.address() as AddressInfo).port;
});
after(() => {
  hub.closeAll();
  server.close();
});

/** A request with exactly the given headers, as another website's page or a re-pointed name would send it. */
function send(method: string, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: Record<string, unknown>; body: any }>((resolve, reject) => {
    const req = request({ host: '127.0.0.1', port, method, path, headers }, (res) => {
      let text = '';
      res.on('data', (chunk) => (text += chunk));
      res.on('end', () => {
        let parsed: unknown = text;
        try {
          parsed = JSON.parse(text);
        } catch {
          // Not JSON: keep the text.
        }
        resolve({ status: res.statusCode!, headers: res.headers, body: parsed });
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const json = { 'Content-Type': 'application/json' };
const definition = JSON.stringify({ name: 'P', tasks: [{ id: 'a', type: 'simulate' }] });

test('the API answers only to the names it was started under', async () => {
  for (const host of [`localhost:${port}`, `127.0.0.1:${port}`, `[::1]:${port}`, 'RUNNER.example']) {
    assert.equal((await send('GET', '/api/pipelines', { Host: host })).status, 200, host);
  }
  // A website whose name was re-pointed at this machine still sends its own name.
  for (const host of [`evil.example:${port}`, 'localhost.evil.example', `127.0.0.1.evil.example:${port}`, 'not a host']) {
    const refused = await send('GET', '/api/pipelines', { Host: host });
    assert.equal(refused.status, 403, host);
    assert.match(refused.body.error, /does not answer to/);
  }
  assert.equal((await send('POST', '/api/pipelines', { ...json, Host: 'evil.example' }, definition)).status, 403);
  assert.equal(store.listPipelines().length, 0, 'nothing was created');
});

test('another website cannot change anything, even with a request that needs no permission', async () => {
  const host = `localhost:${port}`;
  const created = await send('POST', '/api/pipelines', { ...json, Host: host, Origin: `http://${host}` }, definition);
  assert.equal(created.status, 201, 'the app itself may');
  const id = created.body.id;

  // A form on another site can post without a body or special headers.
  for (const origin of ['https://evil.example', `http://localhost:${port + 1}`, 'null']) {
    for (const path of [`/api/pipelines/${id}/runs`, `/api/runs/nope/cancel`]) {
      const refused = await send('POST', path, { Host: host, Origin: origin });
      assert.equal(refused.status, 403, `${origin} ${path}`);
      assert.match(refused.body.error, /other websites/);
    }
    assert.equal((await send('DELETE', `/api/pipelines/${id}`, { Host: host, Origin: origin })).status, 403);
  }
  assert.equal(store.listRuns(id).length, 0, 'no run was started');
  assert.ok(store.getPipeline(id), 'and nothing was deleted');

  // Reading is left to the browser, which does not hand another site the answer.
  assert.equal((await send('GET', '/api/pipelines', { Host: host, Origin: 'https://evil.example' })).status, 200);
  // Scripts and other programs send no Origin at all.
  assert.equal((await send('POST', `/api/pipelines/${id}/runs`, { Host: host })).status, 201);
  await engine.whenIdle();
});

test('a webhook may be called from anywhere: its address is the key', async () => {
  const host = `localhost:${port}`;
  const { body: pipeline } = await send('POST', '/api/pipelines', { ...json, Host: host }, definition);
  const { body: withHook } = await send('PUT', `/api/pipelines/${pipeline.id}/webhook`, { ...json, Host: host }, '{"enabled":true}');
  const path = `/api/hooks/${withHook.webhookToken}`;

  // Through a tunnel the request arrives under the tunnel's name.
  assert.equal((await send('POST', path, { ...json, Host: 'abc123.tunnel.example' }, '{"n":1}')).status, 202);
  assert.equal((await send('POST', path, { ...json, Host: host, Origin: 'https://shop.example' }, '{"n":2}')).status, 202);
  assert.equal((await send('POST', '/api/hooks/wrong', { Host: 'abc123.tunnel.example' })).status, 404);
  await engine.whenIdle();
});

test('every answer tells the browser not to guess types or allow framing', async () => {
  for (const path of ['/api/pipelines', '/api/nope']) {
    const { headers } = await send('GET', path, { Host: `localhost:${port}` });
    assert.equal(headers['x-content-type-options'], 'nosniff', path);
    assert.equal(headers['content-security-policy'], "frame-ancestors 'none'", path);
    assert.equal(headers['referrer-policy'], 'no-referrer', path);
  }
});

test('without a list of names the API answers to any (a server opened to the network on purpose)', async () => {
  const open = createApp(store, engine, hub, scheduler, new Secrets(store, randomBytes(32))).listen(0, '127.0.0.1');
  try {
    if (!open.listening) await new Promise((resolve) => open.once('listening', resolve));
    const openPort = (open.address() as AddressInfo).port;
    const response = await new Promise<number>((resolve, reject) => {
      request({ host: '127.0.0.1', port: openPort, path: '/api/pipelines', headers: { Host: 'anything.example' } }, (res) => {
        res.resume();
        resolve(res.statusCode!);
      })
        .on('error', reject)
        .end();
    });
    assert.equal(response, 200);
  } finally {
    open.close();
  }
});

// ---- secrets in what a task reports ---------------------------------------

test('redaction: a secret is hidden as typed, as written in JSON and as written in a URL', () => {
  const secret = 'p@ss "w/ord"\n&more';
  const seen = [secret, JSON.stringify({ key: secret }), `https://x.test/?key=${encodeURIComponent(secret)}`].join(' | ');
  const clean = redactSecrets(seen, [secret]);
  for (const part of ['p@ss', 'w/ord', 'more', 'p%40ss']) assert.ok(!clean.includes(part), `${part} is gone: ${clean}`);
  assert.equal(clean, '•••••• | {"key":"••••••"} | https://x.test/?key=••••••');
  assert.equal(redactSecrets('nothing to hide', [secret, '']), 'nothing to hide');
});

test('redaction: a URL encodes different characters in different places, and every mix is hidden', () => {
  const secret = 'a b"c/d+e&f=g:h;i,j?k@l$m#n%o€';
  const address = new URL('http://x.test/');
  address.searchParams.set('form', secret);
  const seen = [
    new URL(`http://x.test/p?k=${secret.replace('#', '')}`).href,
    new URL(`http://x.test/${secret.replace(/[?#]/g, '')}`).href,
    address.href,
    encodeURI(secret),
    encodeURIComponent(secret).toLowerCase(),
  ];
  for (const text of seen) {
    const clean = redactSecrets(text.replace(secret.replace('#', ''), secret), [secret]);
    // The two that had "#" or "?" taken out are checked against what was sent.
    const sent = text.includes('p?k=') ? secret.replace('#', '') : text.includes('x.test/a') ? secret.replace(/[?#]/g, '') : secret;
    const result = redactSecrets(text, [sent]);
    assert.ok(result.includes('••••••') && !/[b-o]"?[/+&=:;,?@$]/.test(result.replace(/^http:\/\/x\.test\/(p\?k=|\?form=)?/, '')), `${text} -> ${result}`);
    assert.ok(clean.length > 0);
  }
  // A longer secret that contains a shorter one is hidden whole.
  assert.equal(redactSecrets('key=abcdef!', ['abc', 'abcdef']), 'key=••••••!');
});

test('redaction: the start of a secret left at a cut is hidden, but only where text was cut', () => {
  const secret = 'sk-live-0123456789';
  assert.equal(redactSecrets('token=sk-live-0123', [secret], true), 'token=••••••');
  // Even one character, and a cut inside one character's encoding.
  assert.equal(redactSecrets('ends in s', [secret], true), 'ends in ••••••');
  assert.equal(redactSecrets('k=a%2', ['a"b'], true), 'k=••••••');
  assert.equal(redactSecrets('nothing like it', [secret], true), 'nothing like it');
  // Text that was not cut may happen to end like the secret begins.
  assert.equal(redactSecrets('the price in sk-live', [secret]), 'the price in sk-live');
});

const secretValue = 'tok_5up3r-s3cr3t-value-0123456789';
const echo = createServer((req, res) => {
  const url = new URL(req.url!, 'http://x');
  const pad = Number(url.searchParams.get('pad') ?? 0);
  res.statusCode = Number(url.searchParams.get('status') ?? 200);
  // Says back what it was sent, after some padding: as a real API does in an
  // error message or a "you are logged in as" answer.
  res.end(url.pathname === '/url' ? req.url : 'x'.repeat(pad) + String(req.headers['x-key']));
});
let echoBase = '';
before(async () => {
  await new Promise<void>((resolve) => echo.listen(0, '127.0.0.1', resolve));
  echoBase = `http://127.0.0.1:${(echo.address() as AddressInfo).port}`;
});
after(() => echo.close());

const http = (id: string, config: Partial<HttpConfig>): TaskDefinition => ({
  id,
  type: 'http',
  config: { url: 'https://example.test/', method: 'GET', headers: { 'X-Key': '{{secrets.KEY}}' }, body: null, expectedStatus: [], ...config },
  dependsOn: [],
  retries: 0,
  timeoutMs: 5000,
});

test('http task: a secret the server says back is never stored, even where the answer is cut short', async () => {
  const runStore = new Store(':memory:');
  const secrets = new Secrets(runStore, randomBytes(32));
  secrets.set('KEY', secretValue);
  const runEngine = new Engine(runStore, defaultHandlers, { resolveSecret: (name) => secrets.resolve(name) });
  const half = Math.floor(secretValue.length / 2);
  const urlSecret = 'q r"s/t+u&v=w';
  secrets.set('IN_URL', urlSecret);
  const pipeline = runStore.createPipeline(
    'p',
    [
      http('whole', { url: `${echoBase}/` }),
      // The error message quotes the first 300 characters of the answer, and
      // the stored result stops at 64 KB: both cuts land inside the secret.
      http('cut_in_error', { url: `${echoBase}/?status=500&pad=${300 - half}` }),
      http('cut_at_limit', { url: `${echoBase}/?pad=${RESULT_LIMIT_BYTES - half}` }),
      http('cut_after_two', { url: `${echoBase}/?pad=${RESULT_LIMIT_BYTES - 2}` }),
      // The address itself carries a secret, and the server says the address back.
      http('in_url', { url: `${echoBase}/url?k={{secrets.IN_URL}}`, headers: {} }),
      http('in_url_error', { url: `${echoBase}/url?status=500&k={{secrets.IN_URL}}`, headers: {} }),
    ],
    Date.now(),
  );
  const run = runEngine.enqueue(pipeline.id)!;
  await runEngine.whenIdle();
  const result = runStore.getRun(run.id)!;
  const task = (id: string) => result.tasks.find((t) => t.taskId === id)!;

  assert.equal(task('whole').result, '••••••');
  assert.match(task('cut_in_error').error!, /responded 500 .*x••••••$/);
  assert.match(task('cut_at_limit').result!, /x••••••$/);
  assert.match(task('cut_at_limit').output!, /only the first 64 KB kept/);
  assert.match(task('cut_after_two').result!, /x••••••$/);
  assert.equal(task('in_url').result, '/url?k=••••••');
  assert.match(task('in_url_error').error!, /k=•••••• responded 500 .*k=••••••$/);
  for (const piece of ['r"s', 'r%22s', 's/t', 't+u', 'u&v', 'v=w']) assert.ok(!JSON.stringify(result).includes(piece), piece);
  const stored = JSON.stringify(result);
  for (let length = 4; length <= secretValue.length; length++) {
    assert.ok(!stored.includes(secretValue.slice(0, length)), `no ${length}-character start of the secret is stored`);
  }
});

test('http task: an answer cut in the middle of a character ends cleanly', async () => {
  const wide = createServer((_req, res) => res.end('x' + '€'.repeat(RESULT_LIMIT_BYTES)));
  await new Promise<void>((resolve) => wide.listen(0, '127.0.0.1', resolve));
  try {
    const runStore = new Store(':memory:');
    const runEngine = new Engine(runStore, defaultHandlers);
    const url = `http://127.0.0.1:${(wide.address() as AddressInfo).port}/`;
    const run = runEngine.enqueue(runStore.createPipeline('p', [http('wide', { url, headers: {} })], Date.now()).id)!;
    await runEngine.whenIdle();
    const text = runStore.getRun(run.id)!.tasks[0].result!;
    // "€" is three bytes, so after the one-byte "x" the limit falls inside one.
    assert.ok(!text.includes('\uFFFD'), 'no broken character');
    assert.ok(text.endsWith('€'));
  } finally {
    wide.close();
  }
});

// ---- smaller things --------------------------------------------------------

test('cron: "from N, every M" in the day-of-week field stops at Saturday', () => {
  assert.deepEqual([...parseCron('0 0 * * 5/1').dayOfWeek], [5, 6]);
  assert.deepEqual([...parseCron('0 0 * * 1/2').dayOfWeek], [1, 3, 5]);
  assert.deepEqual([...parseCron('5/20 * * * *').minute], [5, 25, 45]);
});

test('data written by a newer version is refused with a reason, not half understood', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'pipeline-runner-'));
  try {
    const file = join(dir, 'pipelines.db');
    new Store(file).close();
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(file);
    db.exec('PRAGMA user_version = 999');
    db.close();
    assert.throws(() => new Store(file), /newer version of Pipeline Runner/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a failed transaction reports its own error and leaves nothing behind', () => {
  const s = new Store(':memory:');
  assert.throws(
    () =>
      s.transaction(() => {
        s.setMeta('half', 'done');
        throw new Error('the real reason');
      }),
    /the real reason/,
  );
  assert.equal(s.getMeta('half'), null);
  // The store is usable afterwards, including for another transaction.
  s.transaction(() => s.setMeta('next', 'ok'));
  assert.equal(s.getMeta('next'), 'ok');
});

test('a header value with a line break is refused when the pipeline is saved', async () => {
  const { validatePipelineInput } = await import('../server/validation.ts');
  const task = (value: string) => ({ name: 'P', tasks: [{ id: 'a', type: 'http', config: { url: 'https://example.test/', headers: { 'X-A': value } } }] });
  for (const bad of ['x\r\ny', 'x\ny', 'x\0y']) {
    const result = validatePipelineInput(task(bad));
    assert.ok(!result.ok && result.errors.some((e) => /single line/.test(e)), JSON.stringify(bad));
  }
  assert.ok(validatePipelineInput(task('Bearer {{secrets.TOKEN}}')).ok);
});
