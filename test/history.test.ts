import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RunDetail, RunPage, RunStatus, ServerEvent } from '../shared/types.ts';
import { reduceRunPage, type RunView } from '../web/src/runList.ts';

// The history page's live-update rules. A run's number doubles as its age
// here: a higher number was created later.
const run = (number: number, status: RunStatus, pipelineId = 'p1'): RunDetail => ({
  id: `run-${number}`,
  pipelineId,
  pipelineName: pipelineId,
  number,
  status,
  trigger: 'manual',
  cancelRequested: false,
  createdAt: number * 1000,
  startedAt: null,
  finishedAt: null,
  taskCounts: {},
  tasks: [],
});
const changed = (number: number, previousStatus: RunStatus | null, status: RunStatus, pipelineId?: string): ServerEvent => ({
  type: 'run',
  run: run(number, status, pipelineId),
  previousStatus,
});
const page = (total: number, ...runs: RunDetail[]): RunPage => ({ runs: runs.map(({ tasks: _tasks, ...summary }) => summary), total });
const view = (overrides: Partial<RunView> = {}): RunView => ({ page: 0, pageSize: 3, ...overrides });
const ids = (data: RunPage) => data.runs.map((r) => r.number);

test('history: a run that moves into the filtered status appears, at its place in the order', () => {
  const running = view({ status: 'running' });
  // The reported case: an empty "running" list, then a run starts.
  let data = reduceRunPage(page(0), changed(5, null, 'queued'), running);
  assert.deepEqual(data, page(0), 'a queued run is not running yet');
  data = reduceRunPage(data, changed(5, 'queued', 'running'), running);
  assert.deepEqual([ids(data), data.total], [[5], 1]);

  // Older and newer runs each go where the server would list them.
  data = reduceRunPage(data, changed(3, 'queued', 'running'), running);
  data = reduceRunPage(data, changed(7, 'queued', 'running'), running);
  assert.deepEqual([ids(data), data.total], [[7, 5, 3], 3]);

  // A full page keeps its size: the oldest row moves to the next page.
  data = reduceRunPage(data, changed(6, 'queued', 'running'), running);
  assert.deepEqual([ids(data), data.total], [[7, 6, 5], 4]);

  for (const status of ['succeeded', 'failed', 'cancelled'] as const) {
    const finished = reduceRunPage(page(0), changed(1, 'running', status), view({ status }));
    assert.deepEqual([ids(finished), finished.total], [[1], 1], status);
  }
});

test('history: a run is never listed or counted twice', () => {
  const running = view({ status: 'running' });
  const start = page(1, run(5, 'running'));
  // More news about a run that is already there (a task finished, say).
  const again = reduceRunPage(start, changed(5, 'running', 'running'), running);
  assert.deepEqual([ids(again), again.total], [[5], 1]);
  // The same transition arriving after a refetch that already included it.
  const replayed = reduceRunPage(start, changed(5, 'queued', 'running'), running);
  assert.deepEqual([ids(replayed), replayed.total], [[5], 1]);
  // A running run on a page we are not showing: already counted.
  const full = page(9, run(9, 'running'), run(8, 'running'), run(7, 'running'));
  assert.equal(reduceRunPage(full, changed(2, 'running', 'running'), running), full);
});

test('history: a run that moves out of the filtered status leaves, shown or not', () => {
  const running = view({ status: 'running' });
  const start = page(5, run(9, 'running'), run(8, 'running'), run(7, 'running'));
  const shown = reduceRunPage(start, changed(8, 'running', 'succeeded'), running);
  assert.deepEqual([ids(shown), shown.total], [[9, 7], 4]);
  const elsewhere = reduceRunPage(shown, changed(2, 'running', 'failed'), running);
  assert.deepEqual([ids(elsewhere), elsewhere.total], [[9, 7], 3]);
  // A run that was never part of this list changes nothing.
  assert.equal(reduceRunPage(elsewhere, changed(1, 'queued', 'cancelled'), running), elsewhere);
  // "Retry" takes a run out of the failed list.
  const failed = reduceRunPage(page(1, run(4, 'failed')), changed(4, 'failed', 'queued'), view({ status: 'failed' }));
  assert.deepEqual(failed, page(0));
});

test('history: rows that may belong to another page only change the total', () => {
  // First page, more matches than rows: an older run could sit behind rows
  // that are not loaded, so it is counted but not shown.
  const first = page(8, run(9, 'failed'), run(8, 'failed'), run(7, 'failed'));
  const older = reduceRunPage(first, changed(2, 'running', 'failed'), view({ status: 'failed' }));
  assert.deepEqual([ids(older), older.total], [[9, 8, 7], 9]);
  const gap = reduceRunPage(page(8, run(9, 'failed')), changed(2, 'running', 'failed'), view({ status: 'failed' }));
  assert.deepEqual([ids(gap), gap.total], [[9], 9]);

  // Later pages never gain rows, so the list does not move under the reader.
  const second = view({ page: 1 });
  const later = page(6, run(3, 'succeeded'), run(2, 'succeeded'), run(1, 'succeeded'));
  const added = reduceRunPage(later, changed(10, null, 'queued'), second);
  assert.deepEqual([ids(added), added.total], [[3, 2, 1], 7]);
  // With no status filter, a change to a run on another page is no news.
  assert.equal(reduceRunPage(added, changed(10, 'queued', 'running'), second), added);
  assert.equal(reduceRunPage(first, changed(2, 'running', 'failed'), view()), first);
});

test('history: the pipeline filter and deleted pipelines', () => {
  const mine = view({ pipelineId: 'p1' });
  const start = page(1, run(1, 'succeeded'));
  assert.equal(reduceRunPage(start, changed(2, null, 'queued', 'p2'), mine), start, 'another pipeline');
  const added = reduceRunPage(start, changed(2, null, 'queued'), mine);
  assert.deepEqual([ids(added), added.total], [[2, 1], 2]);

  const mixed = page(7, run(3, 'succeeded', 'p2'), run(2, 'succeeded'), run(1, 'succeeded', 'p2'));
  const afterDelete = reduceRunPage(mixed, { type: 'pipeline.deleted', pipelineId: 'p2' }, view());
  assert.deepEqual([ids(afterDelete), afterDelete.total], [[2], 5]);
  assert.deepEqual(reduceRunPage(page(30, run(2, 'succeeded')), { type: 'pipeline.deleted', pipelineId: 'p1' }, mine), page(0));
  assert.equal(reduceRunPage(mixed, { type: 'pipeline.created', pipeline: {} as never }, view()), mixed);
});
