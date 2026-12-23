import { useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { HttpConfig, PipelineDetail, ServerEvent, SimulateConfig, TaskDefinition } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { ErrorNotice, Loading, RunProgress, SettledButton, StatusBadge } from '../components.tsx';
import { Dag } from '../Dag.tsx';
import { elapsed, formatDuration, formatTime, triggerLabel } from '../format.ts';
import { ScheduleControl } from '../ScheduleControl.tsx';
import { WebhookCard } from '../WebhookCard.tsx';
import { useActionError, useLiveResource, useNow } from '../live.ts';
import { toSummary } from '../runList.ts';

type State = PipelineDetail & { deleted?: boolean };

function reduce(pipeline: State, event: ServerEvent): State {
  if (event.type === 'pipeline.deleted' && event.pipelineId === pipeline.id) return { ...pipeline, deleted: true };
  if (event.type === 'pipeline.updated' && event.pipeline.id === pipeline.id) return { ...pipeline, ...event.pipeline };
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

/** How the pipeline has been doing, from the runs shown on the page. */
function summarise(runs: PipelineDetail['runs']) {
  const finished = runs.filter((r) => !ACTIVE_RUN_STATUSES.includes(r.status));
  const succeeded = finished.filter((r) => r.status === 'succeeded');
  const durations = succeeded.flatMap((r) => (r.startedAt !== null && r.finishedAt !== null ? [r.finishedAt - r.startedAt] : []));
  return {
    finished: finished.length,
    succeeded: succeeded.length,
    averageMs: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
    lastFailure: finished.find((r) => r.status === 'failed') ?? null,
  };
}

export function PipelinePage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data: pipeline, error: loadError } = useLiveResource<State>(`pipeline:${id}`, () => api.getPipeline(id), reduce);
  const [error, setError] = useActionError();
  const [busy, setBusy] = useState(false);
  const active = !!pipeline?.runs.some((r) => ACTIVE_RUN_STATUSES.includes(r.status));
  const now = useNow(active || !!pipeline?.schedule, active ? 250 : 1000);

  if (!pipeline) return <Loading error={loadError} />;

  const start = async () => {
    // Buttons stay focusable while their request is in flight (a disabled
    // button would drop keyboard focus), so a repeat press is ignored here.
    if (busy) return;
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

  const stats = summarise(pipeline.runs);

  const remove = async () => {
    const history = pipeline.runs.length > 0 ? ` and its ${pipeline.runs.length} run(s)` : '';
    if (busy || !window.confirm(`Delete "${pipeline.name}"${history}? This cannot be undone.`)) return;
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
          <button className="btn btn-danger" onClick={remove} disabled={pipeline.deleted} aria-disabled={busy || undefined}>
            Delete
          </button>
          {pipeline.deleted ? null : (
            <>
              <Link className="btn" to={`/new?from=${pipeline.id}`}>
                Duplicate
              </Link>
              <Link className="btn" to={`/pipelines/${pipeline.id}/edit`}>
                Edit
              </Link>
            </>
          )}
          <button className="btn btn-primary" onClick={start} disabled={pipeline.deleted} aria-disabled={busy || undefined}>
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
        <dl className="facts">
          <div>
            <dt>Success rate</dt>
            <dd>
              {stats.finished === 0
                ? '–'
                : `${Math.round((stats.succeeded / stats.finished) * 100)}% (${stats.succeeded} of ${stats.finished} finished runs)`}
            </dd>
          </div>
          <div>
            <dt>Average successful run</dt>
            <dd>{stats.averageMs === null ? '–' : formatDuration(stats.averageMs)}</dd>
          </div>
          <div>
            <dt>Last failure</dt>
            <dd>
              {stats.lastFailure ? (
                <Link to={`/runs/${stats.lastFailure.id}`}>
                  Run #{stats.lastFailure.number}, {formatTime(stats.lastFailure.finishedAt)}
                </Link>
              ) : (
                '–'
              )}
            </dd>
          </div>
          <div className="facts-full">
            <dt>
              <label htmlFor="schedule">Schedule</label>
            </dt>
            <dd>
              <ScheduleControl pipeline={pipeline} now={now} disabled={pipeline.deleted} onError={setError} />
            </dd>
          </div>
        </dl>
      </section>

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

      <WebhookCard pipeline={pipeline} disabled={pipeline.deleted} onError={setError} />

      <section className="card">
        <div className="card-head">
          <h2>Runs</h2>
          {pipeline.runs.length > 0 ? <Link to={`/history?pipeline=${pipeline.id}`}>Filter in run history</Link> : null}
        </div>
        {pipeline.runs.length === 0 ? (
          <p className="muted">This pipeline has not run yet.</p>
        ) : (
          <div className="table-wrap">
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
                    <td className="muted nowrap">{triggerLabel(run.trigger)}</td>
                    <td>
                      <RunProgress run={run} />
                    </td>
                    <td className="nowrap">{formatTime(run.startedAt ?? run.createdAt)}</td>
                    <td className="nowrap num">{elapsed(run.startedAt, run.finishedAt, now)}</td>
                    <td className="actions">
                      {/* A new run's row pushes the others down, so this can
                          appear under a pointer that was aiming elsewhere. */}
                      {ACTIVE_RUN_STATUSES.includes(run.status) ? (
                        <SettledButton
                          className="btn btn-danger"
                          onClick={() => (run.cancelRequested ? undefined : cancel(run.id))}
                          aria-disabled={run.cancelRequested || undefined}
                          aria-label={`Cancel run #${run.number}`}
                        >
                          Cancel run
                        </SettledButton>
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
