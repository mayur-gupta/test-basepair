import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { HttpConfig, PipelineDetail, ServerEvent, SimulateConfig, TaskDefinition } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { ErrorNotice, Loading, RunProgress, StatusBadge } from '../components.tsx';
import { Dag } from '../Dag.tsx';
import { elapsed, formatDuration, formatTime } from '../format.ts';
import { useLiveResource, useNow } from '../live.ts';
import { toSummary } from './PipelinesPage.tsx';

type State = PipelineDetail & { deleted?: boolean };

function reduce(pipeline: State, event: ServerEvent): State {
  if (event.type === 'pipeline.deleted' && event.pipelineId === pipeline.id) return { ...pipeline, deleted: true };
  if (event.type !== 'run' || event.run.pipelineId !== pipeline.id) return pipeline;
  const summary = toSummary(event.run);
  const runs = pipeline.runs.some((r) => r.id === summary.id)
    ? pipeline.runs.map((r) => (r.id === summary.id ? summary : r))
    : [summary, ...pipeline.runs].sort((a, b) => b.number - a.number);
  return { ...pipeline, runs };
}

export function describeTask(task: Pick<TaskDefinition, 'type' | 'config'>): string {
  if (task.type === 'http') {
    const config = task.config as HttpConfig;
    return `${config.method} ${config.url}`;
  }
  const config = task.config as SimulateConfig;
  const fails =
    config.failureRate >= 1 ? ', always fails' : config.failureRate > 0 ? `, fails ${Math.round(config.failureRate * 100)}% of the time` : '';
  return `Simulated work, ${formatDuration(config.durationMs)}${fails}`;
}

export function PipelinePage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data: pipeline, error: loadError } = useLiveResource<State>(`pipeline:${id}`, () => api.getPipeline(id), reduce);
  const [error, setError] = useState<RequestError | null>(null);
  const [busy, setBusy] = useState(false);
  const active = !!pipeline?.runs.some((r) => ACTIVE_RUN_STATUSES.includes(r.status));
  const now = useNow(active);

  if (!pipeline) return <Loading error={loadError} />;

  const start = async () => {
    setBusy(true);
    setError(null);
    try {
      const run = await api.startRun(pipeline.id);
      navigate(`/runs/${run.id}`);
    } catch (err) {
      setError(err as RequestError);
      setBusy(false);
    }
  };

  const cancel = async (runId: string) => {
    setError(null);
    try {
      // The row updates through the event stream.
      await api.cancelRun(runId);
    } catch (err) {
      setError(err as RequestError);
    }
  };

  const remove = async () => {
    const history = pipeline.runs.length > 0 ? ` and its ${pipeline.runs.length} run(s)` : '';
    if (!window.confirm(`Delete "${pipeline.name}"${history}? This cannot be undone.`)) return;
    setBusy(true);
    setError(null);
    try {
      await api.deletePipeline(pipeline.id);
      navigate('/');
    } catch (err) {
      setError(err as RequestError);
      setBusy(false);
    }
  };

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/">Pipelines</Link> <span aria-hidden="true">/</span> <span>{pipeline.name}</span>
      </nav>
      <div className="page-head">
        <h1>{pipeline.name}</h1>
        <div className="head-actions">
          <button className="btn btn-danger" onClick={remove} disabled={busy || pipeline.deleted}>
            Delete
          </button>
          <button className="btn btn-primary" onClick={start} disabled={busy || pipeline.deleted}>
            ▶ Run pipeline
          </button>
        </div>
      </div>
      {pipeline.deleted ? (
        <div className="notice notice-error" role="alert">
          This pipeline was deleted. <Link to="/">Back to pipelines</Link>
        </div>
      ) : null}
      <ErrorNotice error={error} onDismiss={() => setError(null)} />

      <section className="card">
        <h2>Tasks</h2>
        <p className="muted small">Tasks in the same column do not depend on each other and run at the same time.</p>
        <Dag nodes={pipeline.tasks} />
        <div className="table-wrap">
          <table className="table table-compact">
            <thead>
              <tr>
                <th>Task</th>
                <th>What it does</th>
                <th>Runs after</th>
                <th>Retries</th>
                <th>Time limit</th>
              </tr>
            </thead>
            <tbody>
              {pipeline.tasks.map((task) => (
                <tr key={task.id}>
                  <td className="mono">{task.id}</td>
                  <td>{describeTask(task)}</td>
                  <td className="mono">{task.dependsOn.length ? task.dependsOn.join(', ') : <span className="muted">–</span>}</td>
                  <td className="num">{task.retries}</td>
                  <td className="num">{formatDuration(task.timeoutMs)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="card">
        <h2>Runs</h2>
        {pipeline.runs.length === 0 ? (
          <p className="muted">This pipeline has not run yet.</p>
        ) : (
          <div className="table-wrap">
            <table className="table">
              <thead>
                <tr>
                  <th>Run</th>
                  <th>Status</th>
                  <th>Progress</th>
                  <th>Started</th>
                  <th>Duration</th>
                  <th>
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {pipeline.runs.map((run) => (
                  <tr key={run.id}>
                    <td>
                      <Link to={`/runs/${run.id}`} className="row-title">
                        Run #{run.number}
                      </Link>
                    </td>
                    <td>
                      <StatusBadge status={run.status} />
                    </td>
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
                          aria-label={`Cancel run #${run.number}`}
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
        )}
      </section>
    </>
  );
}
