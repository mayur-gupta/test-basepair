import { useState } from 'react';
import { Link } from 'react-router';
import type { PipelineListItem, RunDetail, RunSummary, ServerEvent } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { Empty, ErrorNotice, Loading, RunProgress, StatusBadge } from '../components.tsx';
import { describeSchedule, elapsed, formatRelative } from '../format.ts';
import { useActionError, useLiveResource, useNow } from '../live.ts';

export function toSummary(run: RunDetail): RunSummary {
  const { tasks: _tasks, triggerBody: _triggerBody, ...summary } = run;
  return summary;
}

function reduce(list: PipelineListItem[], event: ServerEvent): PipelineListItem[] {
  switch (event.type) {
    case 'run':
      return list.map((p) =>
        p.id === event.run.pipelineId && (!p.latestRun || event.run.number >= p.latestRun.number)
          ? { ...p, latestRun: toSummary(event.run), runCount: Math.max(p.runCount, event.run.number) }
          : p,
      );
    case 'pipeline.created':
      return list.some((p) => p.id === event.pipeline.id)
        ? list
        : [{ ...event.pipeline, runCount: 0, latestRun: null }, ...list];
    case 'pipeline.updated':
      return list.map((p) => (p.id === event.pipeline.id ? { ...p, ...event.pipeline } : p));
    case 'pipeline.deleted':
      return list.filter((p) => p.id !== event.pipelineId);
  }
}

export function PipelinesPage() {
  const { data: pipelines, error: loadError } = useLiveResource('pipelines', api.listPipelines, reduce);
  const [error, setError] = useActionError();
  const [busy, setBusy] = useState<string | null>(null);
  const anyActive = !!pipelines?.some((p) => p.latestRun && ACTIVE_RUN_STATUSES.includes(p.latestRun.status));
  const now = useNow(true, anyActive ? 250 : 10_000);

  // Results are not applied here: the row updates through the event stream.
  const act = async (pipelineId: string, action: () => Promise<unknown>) => {
    setBusy(pipelineId);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err as RequestError);
    } finally {
      setBusy(null);
    }
  };
  const remove = (p: PipelineListItem) => {
    const history = p.runCount > 0 ? ` and its ${p.runCount} ${p.runCount === 1 ? 'run' : 'runs'}` : '';
    if (!window.confirm(`Delete "${p.name}"${history}? This cannot be undone.`)) return;
    void act(p.id, () => api.deletePipeline(p.id));
  };

  return (
    <>
      <div className="page-head">
        <h1>Pipelines</h1>
        <Link to="/new" className="btn btn-primary">
          New pipeline
        </Link>
      </div>
      <ErrorNotice error={error} onDismiss={() => setError(null)} />
      {!pipelines ? (
        <Loading error={loadError} backLink={false} />
      ) : pipelines.length === 0 ? (
        <Empty title="No pipelines yet">
          <p className="muted">A pipeline is a set of tasks and the order they depend on each other.</p>
          <Link to="/new" className="btn btn-primary">
            Create your first pipeline
          </Link>
        </Empty>
      ) : (
        <div className="card table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Pipeline</th>
                <th>Latest run</th>
                <th>Progress</th>
                <th>Started</th>
                <th>Duration</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {pipelines.map((p) => {
                const run = p.latestRun;
                const active = !!run && ACTIVE_RUN_STATUSES.includes(run.status);
                return (
                  <tr key={p.id}>
                    <td className="name-cell">
                      <Link to={`/pipelines/${p.id}`} className="row-title">
                        {p.name}
                      </Link>
                      <div className="muted small">
                        {p.tasks.length} {p.tasks.length === 1 ? 'task' : 'tasks'} · {p.runCount}{' '}
                        {p.runCount === 1 ? 'run' : 'runs'}
                        {p.schedule ? ` · runs ${describeSchedule(p.schedule)}` : ''}
                        {p.webhookToken ? ' · webhook' : ''}
                      </div>
                    </td>
                    {run ? (
                      <>
                        <td>
                          <Link to={`/runs/${run.id}`} className="badge-link" title={`Open run #${run.number}`}>
                            <StatusBadge status={run.status} note={`#${run.number}`} />
                          </Link>
                        </td>
                        <td>
                          <RunProgress run={run} />
                        </td>
                        <td className="nowrap">{formatRelative(run.startedAt ?? run.createdAt, now)}</td>
                        <td className="nowrap num">{elapsed(run.startedAt, run.finishedAt, now)}</td>
                      </>
                    ) : (
                      <td colSpan={4} className="muted">
                        Never run
                      </td>
                    )}
                    <td className="actions">
                      {active ? (
                        <button
                          className="btn btn-danger"
                          onClick={() => act(p.id, () => api.cancelRun(run!.id))}
                          disabled={busy === p.id || run!.cancelRequested}
                          aria-label={`Cancel run #${run!.number} of ${p.name}`}
                        >
                          Cancel run
                        </button>
                      ) : null}
                      <button className="btn" onClick={() => act(p.id, () => api.startRun(p.id))} disabled={busy === p.id} aria-label={`Run ${p.name}`}>
                        ▶ Run
                      </button>
                      <button
                        className="btn btn-quiet btn-danger"
                        onClick={() => remove(p)}
                        disabled={busy === p.id}
                        aria-label={`Delete ${p.name}`}
                        title="Delete pipeline"
                      >
                        Delete
                      </button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </>
  );
}
