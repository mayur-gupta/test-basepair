import { useEffect, useState } from 'react';
import { Link, useSearchParams } from 'react-router';
import type { PipelineListItem, RunPage, RunStatus, ServerEvent } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { Empty, ErrorNotice, Loading, RunProgress, StatusBadge, statusLabel } from '../components.tsx';
import { elapsed, formatTime, triggerLabel } from '../format.ts';
import { useActionError, useLiveResource, useNow } from '../live.ts';
import { toSummary } from './PipelinesPage.tsx';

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

  const [pipelines, setPipelines] = useState<PipelineListItem[]>([]);
  useEffect(() => {
    api.listPipelines().then(setPipelines, () => {});
  }, []);

  const matches = (run: { status: RunStatus; pipelineId: string }) =>
    (!status || run.status === status) && (!pipelineId || run.pipelineId === pipelineId);

  const reduce = (data: RunPage, event: ServerEvent): RunPage => {
    if (event.type === 'pipeline.deleted') {
      const runs = data.runs.filter((r) => r.pipelineId !== event.pipelineId);
      return runs.length === data.runs.length ? data : { runs, total: data.total - (data.runs.length - runs.length) };
    }
    if (event.type !== 'run') return data;
    const summary = toSummary(event.run);
    const shown = data.runs.some((r) => r.id === summary.id);
    if (shown) {
      // A run that no longer fits the filter (e.g. "running" → succeeded) leaves the list.
      return matches(summary)
        ? { ...data, runs: data.runs.map((r) => (r.id === summary.id ? summary : r)) }
        : { runs: data.runs.filter((r) => r.id !== summary.id), total: data.total - 1 };
    }
    // A new run: it belongs at the top of the first page. Updates to runs on
    // other pages are ignored (new runs always arrive in the "queued" state).
    if (!matches(summary) || summary.status !== 'queued') return data;
    return page === 0
      ? { runs: [summary, ...data.runs].slice(0, PAGE_SIZE), total: data.total + 1 }
      : { ...data, total: data.total + 1 };
  };

  const { data, error: loadError } = useLiveResource<RunPage>(
    `history:${status ?? ''}:${pipelineId}:${page}`,
    () => api.listRuns({ status, pipelineId: pipelineId || undefined, limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
    reduce,
  );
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

  const cancel = async (runId: string) => {
    setError(null);
    try {
      await api.cancelRun(runId);
    } catch (err) {
      setError(err as RequestError);
    }
  };

  const pages = data ? Math.max(1, Math.ceil(data.total / PAGE_SIZE)) : 1;
  const filtered = !!status || !!pipelineId || page > 0;

  // A page past the end (an old link, a hand-edited address, or runs that
  // were deleted since) has nothing to show and no way back, so go to the
  // last page there is. Replacing keeps the dead address out of the history.
  const pastEnd = !!data && page >= pages;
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

      {!data || pastEnd ? (
        <Loading error={loadError} backLink={false} />
      ) : data.runs.length === 0 ? (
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
          <div className="card table-wrap">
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
                          onClick={() => cancel(run.id)}
                          disabled={run.cancelRequested}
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
            <button className="btn" onClick={() => update({ page: String(page) })} disabled={page === 0}>
              Newer
            </button>
            <button className="btn" onClick={() => update({ page: String(page + 2) })} disabled={page + 1 >= pages}>
              Older
            </button>
          </div>
        </>
      )}
    </>
  );
}
