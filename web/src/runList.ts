// Keeping a list of runs current from the event stream. No React in here, so
// the rules can be tested on their own.

import type { RunDetail, RunPage, RunStatus, RunSummary, ServerEvent } from '../../shared/types.ts';

export function toSummary(run: RunDetail): RunSummary {
  const { tasks: _tasks, triggerBody: _triggerBody, ...summary } = run;
  return summary;
}

/** Which slice of the run history a page is showing. */
export interface RunView {
  status?: RunStatus;
  /** Empty or missing for all pipelines. */
  pipelineId?: string;
  /** Zero-based. */
  page: number;
  pageSize: number;
}

/**
 * A page of runs as the history page holds it. `outdated` is set once events
 * have left it unable to say what the server holds, and stays set until the
 * page is fetched again (a fetched page never carries it).
 */
export interface LiveRunPage extends RunPage {
  outdated?: true;
}

/**
 * Where a run that just started matching goes in a newest-first page, or -1
 * if that cannot be told from this page alone. Past the last row is only
 * certain when the page shows every match; otherwise rows we have not loaded
 * may come first.
 */
function insertAt(data: RunPage, run: RunSummary): number {
  // The server breaks ties on insertion order, which a run that only now
  // matches may well win, so it goes above rows created in the same instant.
  const index = data.runs.findIndex((r) => r.createdAt <= run.createdAt);
  if (index >= 0) return index;
  return data.runs.length >= data.total ? data.runs.length : -1;
}

/**
 * Folds one server event into a page of the run history.
 *
 * A run already on the page is updated in place, or dropped once it no longer
 * fits the filters. A run that is not on the page changes the total only when
 * the event says it crossed the filter (it matches now and did not before, or
 * the other way round); a run that matched all along is already counted. On
 * the first page a newly matching run also gets its row. Later pages keep
 * their rows, so the list does not move under the reader.
 *
 * Two things cannot be worked out from a page alone, and mark the result
 * `outdated` so that the page is fetched again:
 * - how many runs a deleted pipeline took with it, beyond the rows shown;
 * - which rows come next once the last row shown has left. Rows are not
 *   backfilled one by one, but an empty page would read as "no runs" while
 *   the server may still have some.
 */
export function reduceRunPage(data: LiveRunPage, event: ServerEvent, view: RunView): LiveRunPage {
  const next = foldEvent(data, event, view);
  const lostCount = event.type === 'pipeline.deleted' && (!view.pipelineId || view.pipelineId === event.pipelineId);
  const ranOut = data.runs.length > 0 && next.runs.length === 0;
  if (!data.outdated && !lostCount && !ranOut) return next;
  return next.outdated ? next : { ...next, outdated: true };
}

function foldEvent(data: LiveRunPage, event: ServerEvent, view: RunView): LiveRunPage {
  if (event.type === 'pipeline.deleted') {
    // Every run of a deleted pipeline goes with it.
    if (view.pipelineId === event.pipelineId) return data.total === 0 ? data : { runs: [], total: 0 };
    const runs = data.runs.filter((r) => r.pipelineId !== event.pipelineId);
    return runs.length === data.runs.length ? data : { runs, total: data.total - (data.runs.length - runs.length) };
  }
  if (event.type !== 'run') return data;

  const run = toSummary(event.run);
  const fits = (status: RunStatus) => (!view.status || status === view.status) && (!view.pipelineId || run.pipelineId === view.pipelineId);
  const matches = fits(run.status);

  if (data.runs.some((r) => r.id === run.id)) {
    return matches
      ? { ...data, runs: data.runs.map((r) => (r.id === run.id ? run : r)) }
      : { runs: data.runs.filter((r) => r.id !== run.id), total: Math.max(0, data.total - 1) };
  }

  const matched = event.previousStatus !== null && fits(event.previousStatus);
  if (matched === matches) return data;
  // It was counted on a page we are not showing and has now left the filter.
  if (!matches) return { ...data, total: Math.max(0, data.total - 1) };

  const index = view.page === 0 ? insertAt(data, run) : -1;
  if (index < 0) return { ...data, total: data.total + 1 };
  return { runs: [...data.runs.slice(0, index), run, ...data.runs.slice(index)].slice(0, view.pageSize), total: data.total + 1 };
}
