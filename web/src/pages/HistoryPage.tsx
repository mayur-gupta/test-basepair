import { useEffect } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { RunStatus, RunSummary, ServerEvent } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { Empty, ErrorNotice, Loading, RunProgress, StatusBadge, statusLabel } from '../components.tsx';
import { elapsed, formatTime, triggerLabel } from '../format.ts';
import { useActionError, useLiveResource, useNow } from '../live.ts';
import { reduceRunPage, type LiveRunPage } from '../runList.ts';
import { reducePipelineList } from './PipelinesPage.tsx';

const PAGE_SIZE = 20;
const STATUSES: RunStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

/** The zero-based page for a "page" URL value. Anything but a whole number of 1 or more is the first page. */
function parsePage(text: string | null): number {
  if (text === null || !/^\d{1,9}$/.test(text)) return 0;
  return Math.max(0, Number(text) - 1);
}

export function HistoryPage() {
  // Filters live in the URL so a filtered view can be bookmarked and the
  // back button works.
  const [params, setParams] = useSearchParams();
  const status = STATUSES.find((s) => s === params.get('status'));
  const pipelineId = params.get('pipeline') ?? '';
  const page = parsePage(params.get('page'));

  // Live, so a pipeline created or renamed elsewhere shows up in the filter.
  const { data: pipelineList } = useLiveResource('pipelines', api.listPipelines, reducePipelineList);
  const pipelines = pipelineList ?? [];

  const reduce = (data: LiveRunPage, event: ServerEvent): LiveRunPage =>
    reduceRunPage(data, event, { status, pipelineId, page, pageSize: PAGE_SIZE });

  // The rows of the previous page or filter stay up (dimmed) while the next
  // ones load. Taking the table away for that moment would also take away the
  // pager button that was just pressed, and keyboard focus with it.
  const { data, error: loadError, stale, refetch } = useLiveResource<LiveRunPage>(
    `history:${status ?? ''}:${pipelineId}:${page}`,
    () => api.listRuns({ status, pipelineId: pipelineId || undefined, limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
    reduce,
    { keepPrevious: true },
  );
  // Events can leave the page unable to tell what the server holds (see
  // reduceRunPage). It is then fetched again, once for each such page: the
  // answer is a new page that is not marked, so an empty answer stays empty.
  const outdated = !stale && !!data?.outdated;
  useEffect(() => {
    if (outdated) refetch();
  }, [data, outdated]);
  const [error, setError] = useActionError();
  const anyActive = !!data?.runs.some((r) => ACTIVE_RUN_STATUSES.includes(r.status));
  const now = useNow(anyActive);

  const update = (changes: Record<string, string>) => {
    const next = new URLSearchParams(params);
    for (const [key, value] of Object.entries(changes)) {
      if (value) next.set(key, value);
      else next.delete(key);
    }
    // Changing a filter starts again from the first page.
    if (!('page' in changes)) next.delete('page');
    setParams(next);
  };

  const cancel = async (run: RunSummary) => {
    // The button stays focusable once pressed, so a second press lands here.
    if (run.cancelRequested) return;
    setError(null);
    try {
      await api.cancelRun(run.id);
    } catch (err) {
      setError(err as RequestError);
    }
  };

  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  const filtered = !!status || !!pipelineId || page > 0;

  // A page past the end (an old link, a hand-edited address, or runs that
  // were deleted since) has nothing to show and no way back, so go to the
  // last page there is. Replacing keeps the dead address out of the history.
  // Judged on this page's own answer only, not on rows left from the last one.
  const pastEnd = !!data && !stale && page >= pages;

  // The filtered pipeline stays in the list when it is not among the
  // pipelines (deleted, or the list has not loaded), so the box never reads
  // "All pipelines" over a filtered table.
  const unlisted = pipelineId !== '' && !pipelines.some((p) => p.id === pipelineId);
  const unlistedName = data?.runs.find((r) => r.pipelineId === pipelineId)?.pipelineName ?? (pipelineList ? 'Deleted pipeline' : 'Selected pipeline');
  useEffect(() => {
    if (!pastEnd) return;
    const next = new URLSearchParams(params);
    if (pages > 1) next.set('page', String(pages));
    else next.delete('page');
    setParams(next, { replace: true });
  }, [pastEnd, pages]);

  return (
    <>
      <div className="page-head">
        <h1>Run history</h1>
        <div className="filters">
          <label className="field">
            <span className="field-label">Status</span>
            <select className="input" value={status ?? ''} onChange={(e) => update({ status: e.target.value })}>
              <option value="">All statuses</option>
              {STATUSES.map((s) => (
                <option key={s} value={s}>
                  {statusLabel(s)}
                </option>
              ))}
            </select>
          </label>
          <label className="field">
            <span className="field-label">Pipeline</span>
            <select className="input" value={pipelineId} onChange={(e) => update({ pipeline: e.target.value })}>
              <option value="">All pipelines</option>
              {unlisted ? <option value={pipelineId}>{unlistedName}</option> : null}
              {pipelines.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>
      <ErrorNotice error={error} onDismiss={() => setError(null)} />

      {/* Rows left from the previous view stay up while the next one loads, but
          an empty previous view has nothing worth keeping: drawn here it would
          read as "no runs" in the new view's words before the server has
          answered for it. */}
      {!data || pastEnd || (stale && data.runs.length === 0) ? (
        <Loading error={loadError} backLink={false} />
      ) : data.runs.length === 0 && !outdated ? (
        // Only an answer from the server may say there are no runs. A page whose
        // rows ran out keeps its (empty) table and pager, marked busy, until then.
        <Empty title={filtered ? 'No runs match these filters' : 'Nothing has run yet'}>
          {filtered ? (
            <button className="btn" onClick={() => setParams({})}>
              Clear filters
            </button>
          ) : (
            <p className="muted">
              Start a run from the <Link to="/">pipelines page</Link> and it will show up here.
            </p>
          )}
        </Empty>
      ) : (
        <>
          <div className="card table-wrap" aria-busy={stale || outdated || undefined}>
            <table className="table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Started by</th>
                  <th>Progress</th>
                  <th>Started</th>
                  <th>Duration</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.runs.map((run) => (
                  <tr key={run.id}>
                    <td className="name-cell">
                      <Link to={`/runs/${run.id}`} className="row-title">
                        {run.pipelineName} #{run.number}
                      </Link>
                    </td>
                    <td>
                      <StatusBadge status={run.status} />
                    </td>
                    <td className="muted nowrap">{triggerLabel(run.trigger)}</td>
                    <td>
                      <RunProgress run={run} />
                    </td>
                    <td className="nowrap">{formatTime(run.startedAt ?? run.createdAt)}</td>
                    <td className="nowrap num">{elapsed(run.startedAt, run.finishedAt, now)}</td>
                    <td className="actions">
                      {ACTIVE_RUN_STATUSES.includes(run.status) ? (
                        <button
                          className="btn btn-danger"
                          onClick={() => cancel(run)}
                          aria-disabled={run.cancelRequested || undefined}
                          aria-label={`Cancel ${run.pipelineName} run #${run.number}`}
                        >
                          Cancel run
                        </button>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="pager">
            <span className="muted">
              {data.total} {data.total === 1 ? 'run' : 'runs'}, page {page + 1} of {pages}
            </span>
            {/* aria-disabled, not disabled: a button that reaches the first or
                last page keeps keyboard focus, and its press is ignored. */}
            <button className="btn" onClick={() => (page === 0 ? undefined : update({ page: String(page) }))} aria-disabled={page === 0 || undefined}>
              Newer
            </button>
            <button className="btn" onClick={() => (page + 1 >= pages ? undefined : update({ page: String(page + 2) }))} aria-disabled={page + 1 >= pages || undefined}>
              Older
            </button>
          </div>
        </>
      )}
    </>
  );
}
