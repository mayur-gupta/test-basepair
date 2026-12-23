import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validatePipelineInput } from '../server/validation.ts';
import { computeLevels, validateGraph } from '../shared/dag.ts';
import { isHttpUrlTemplate } from '../shared/expressions.ts';

const node = (id: string, ...dependsOn: string[]) => ({ id, dependsOn });

test('accepts a valid graph', () => {
  assert.deepEqual(validateGraph([node('a'), node('b', 'a'), node('c', 'a'), node('d', 'b', 'c')]), []);
});

test('rejects an empty pipeline', () => {
  assert.equal(validateGraph([]).length, 1);
});

test('rejects duplicate ids, unknown dependencies and self-dependencies', () => {
  assert.match(validateGraph([node('a'), node('a')])[0], /more than once/);
  assert.match(validateGraph([node('a', 'ghost')])[0], /unknown task "ghost"/);
  assert.match(validateGraph([node('a', 'a')])[0], /depends on itself/);
});

test('rejects cycles and names the tasks involved', () => {
  const errors = validateGraph([node('a', 'c'), node('b', 'a'), node('c', 'b'), node('solo')]);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /Dependency cycle/);
  for (const id of ['a', 'b', 'c']) assert.ok(errors[0].includes(id));
  assert.ok(!errors[0].includes('solo'));
});

test('levels follow the longest dependency chain', () => {
  const levels = computeLevels([node('a'), node('b', 'a'), node('c', 'a', 'b'), node('d')]);
  assert.deepEqual(Object.fromEntries(levels), { a: 0, b: 1, c: 2, d: 0 });
});

test('API input: applies defaults and reports shape and graph errors', () => {
  const ok = validatePipelineInput({ name: '  Demo ', tasks: [{ id: 'a', type: 'simulate' }] });
  assert.ok(ok.ok);
  assert.equal(ok.name, 'Demo');
  assert.deepEqual(ok.tasks[0], {
    id: 'a',
    type: 'simulate',
    config: { durationMs: 1000, failureRate: 0 },
    dependsOn: [],
    retries: 0,
    timeoutMs: 30_000,
  });

  const noName = validatePipelineInput({ name: '', tasks: [{ id: 'a', type: 'simulate' }] });
  assert.ok(!noName.ok && noName.errors[0].includes('name'));

  const cycle = validatePipelineInput({
    name: 'x',
    tasks: [
      { id: 'a', type: 'simulate', dependsOn: ['b'] },
      { id: 'b', type: 'simulate', dependsOn: ['a'] },
    ],
  });
  assert.ok(!cycle.ok && /cycle/i.test(cycle.errors[0]));

  const badUrl = validatePipelineInput({ name: 'x', tasks: [{ id: 'a', type: 'http', config: { url: 'ftp://x' } }] });
  assert.ok(!badUrl.ok);
});

test('a URL may contain expressions, with spaces and filters, anywhere after the scheme', () => {
  for (const url of [
    'https://example.com/a',
    'HTTP://example.com',
    'http://127.0.0.1:3000/api/runs/{{ run.id }}',
    'https://example.com/items/{{tasks.a.output.id | json}}?n={{run.number}}',
    'https://{{secrets.HOST}}/{{tasks.a.output.id}}',
    '  https://example.com/padded  ',
  ]) {
    assert.equal(isHttpUrlTemplate(url), true, url);
  }
  for (const url of ['', 'example.com', 'ftp://example.com', '{{secrets.URL}}', 'http://', 'https://exa mple.com/', 'javascript:alert(1)']) {
    assert.equal(isHttpUrlTemplate(url), false, url);
  }
});

test('the API accepts and refuses the same URLs as the shared check', () => {
  const withUrl = (url: string) => validatePipelineInput({ name: 'p', tasks: [{ id: 'a', type: 'http', config: { url } }] });
  assert.equal(withUrl('http://127.0.0.1:3000/api/runs/{{ run.id }}').ok, true);
  assert.equal(withUrl('{{secrets.URL}}').ok, false);
});

test('a missing URL is reported once, not also as a malformed one', () => {
  const withUrl = (url: string) => validatePipelineInput({ name: 'p', tasks: [{ id: 'a', type: 'http', config: { url } }] });
  for (const url of ['', '   ']) {
    const result = withUrl(url);
    assert.ok(!result.ok);
    assert.deepEqual(result.errors, ['tasks.0.config.url: A URL is required.']);
  }
  const absent = validatePipelineInput({ name: 'p', tasks: [{ id: 'a', type: 'http', config: {} }] });
  assert.ok(!absent.ok);
  assert.deepEqual(absent.errors, ['tasks.0.config.url: A URL is required.']);
  const malformed = withUrl('ftp://x');
  assert.ok(!malformed.ok);
  assert.deepEqual(malformed.errors, ['tasks.0.config.url: Must be an http(s) URL.']);
});
