import { useState } from 'react';
import { Link } from 'react-router';
import type { PipelineListItem, RunDetail, RunSummary, ServerEvent } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { Empty, ErrorNotice, Loading, RunProgress, StatusBadge } from '../components.tsx';
import { elapsed, formatRelative } from '../format.ts';
import { useLiveResource, useNow } from '../live.ts';

export function toSummary(run: RunDetail): RunSummary {
  const { tasks: _tasks, ...summary } = run;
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
    case 'pipeline.deleted':
      return list.filter((p) => p.id !== event.pipelineId);
  }
}

export function PipelinesPage() {
  const { data: pipelines, error: loadError } = useLiveResource('pipelines', api.listPipelines, reduce);
  const [error, setError] = useState<RequestError | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const anyActive = !!pipelines?.some((p) => p.latestRun && ACTIVE_RUN_STATUSES.includes(p.latestRun.status));
  const now = useNow(true, anyActive ? 250 : 10_000);

  const start = async (pipelineId: string) => {
    setStarting(pipelineId);
    setError(null);
    try {
      // The new run shows up in the row through the event stream.
      await api.startRun(pipelineId);
    } catch (err) {
      setError(err as RequestError);
    } finally {
      setStarting(null);
    }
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
        <Loading error={loadError} />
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
                return (
                  <tr key={p.id}>
                    <td>
                      <Link to={`/pipelines/${p.id}`} className="row-title">
                        {p.name}
                      </Link>
                      <div className="muted small">
                        {p.tasks.length} {p.tasks.length === 1 ? 'task' : 'tasks'} · {p.runCount}{' '}
                        {p.runCount === 1 ? 'run' : 'runs'}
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
                      <button className="btn" onClick={() => start(p.id)} disabled={starting === p.id}>
                        ▶ Run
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
