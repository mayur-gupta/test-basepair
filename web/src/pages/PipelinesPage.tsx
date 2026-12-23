import { useState } from 'react';
import { Link } from 'react-router';
import type { PipelineListItem, ServerEvent } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { Empty, ErrorNotice, Loading, RunProgress, SettledButton, StatusBadge, statusLabel } from '../components.tsx';
import { describeSchedule, elapsed, formatRelative } from '../format.ts';
import { useActionError, useLiveResource, useNow } from '../live.ts';
import { toSummary } from '../runList.ts';

/** How many recent runs the strip on each row shows. */
const STRIP = 14;

/** Keeps a list of pipelines current. Shared with the history page's Pipeline filter. */
export function reducePipelineList(list: PipelineListItem[], event: ServerEvent): PipelineListItem[] {
  switch (event.type) {
    case 'run':
      return list.map((p) => {
        if (p.id !== event.run.pipelineId) return p;
        const { id, number, status } = event.run;
        const recentRuns = p.recentRuns.some((r) => r.id === id)
          ? p.recentRuns.map((r) => (r.id === id ? { id, number, status } : r))
          : [...p.recentRuns, { id, number, status }].sort((a, b) => a.number - b.number).slice(-STRIP);
        const isLatest = !p.latestRun || number >= p.latestRun.number;
        return {
          ...p,
          recentRuns,
          latestRun: isLatest ? toSummary(event.run) : p.latestRun,
          runCount: Math.max(p.runCount, number),
        };
      });
    case 'pipeline.created':
      return list.some((p) => p.id === event.pipeline.id)
        ? list
        : [{ ...event.pipeline, runCount: 0, latestRun: null, recentRuns: [] }, ...list];
    case 'pipeline.updated':
      return list.map((p) => (p.id === event.pipeline.id ? { ...p, ...event.pipeline } : p));
    case 'pipeline.deleted':
      return list.filter((p) => p.id !== event.pipelineId);
  }
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** One plain sentence on how things stand, in place of a row of counters. */
function overview(pipelines: PipelineListItem[]): string {
  const running = pipelines.filter((p) => p.latestRun && ACTIVE_RUN_STATUSES.includes(p.latestRun.status)).length;
  const failed = pipelines.filter((p) => p.latestRun?.status === 'failed').length;
  const parts = [running > 0 ? `${running} in progress` : null, failed > 0 ? `${failed} failed on ${failed === 1 ? 'its' : 'their'} last run` : null].filter(Boolean);
  return `${plural(pipelines.length, 'pipeline')}. ${parts.length > 0 ? `${parts.join(', ')}.` : 'Nothing running, nothing failing.'}`;
}

/** The last few runs, oldest on the left, so a streak of failures is visible at a glance. */
function RunStrip({ pipeline }: { pipeline: PipelineListItem }) {
  const empty = Math.max(0, STRIP - pipeline.recentRuns.length);
  return (
    <div className="strip" role="group" aria-label={`Recent runs of ${pipeline.name}`}>
      {Array.from({ length: empty }, (_, i) => (
        <span key={`empty-${i}`} className="strip-tick strip-empty" />
      ))}
      {pipeline.recentRuns.map((run) => (
        <Link
          key={run.id}
          to={`/runs/${run.id}`}
          className={`strip-tick status-${run.status}`}
          title={`Run #${run.number}: ${statusLabel(run.status)}`}
          aria-label={`Run #${run.number}: ${statusLabel(run.status)}`}
        />
      ))}
    </div>
  );
}

export function PipelinesPage() {
  const { data: pipelines, error: loadError } = useLiveResource('pipelines', api.listPipelines, reducePipelineList);
  const [error, setError] = useActionError();
  const [busy, setBusy] = useState<string | null>(null);
  const anyActive = !!pipelines?.some((p) => p.latestRun && ACTIVE_RUN_STATUSES.includes(p.latestRun.status));
  const now = useNow(true, anyActive ? 250 : 10_000);

  // Results are not applied here: the row updates through the event stream.
  const act = async (pipelineId: string, action: () => Promise<unknown>) => {
    // Buttons stay focusable while their request is in flight (a disabled
    // button would drop keyboard focus), so a repeat press is ignored here.
    if (busy === pipelineId) return;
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
    if (busy === p.id) return;
    const history = p.runCount > 0 ? ` and its ${plural(p.runCount, 'run')}` : '';
    if (!window.confirm(`Delete "${p.name}"${history}? This cannot be undone.`)) return;
    void act(p.id, () => api.deletePipeline(p.id));
  };

  return (
    <>
      <div className="page-head">
        <div>
          <h1>Pipelines</h1>
          {pipelines && pipelines.length > 0 ? <p className="page-sub">{overview(pipelines)}</p> : null}
        </div>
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
        <ul className="pipes">
          {pipelines.map((p) => {
            const run = p.latestRun;
            const active = !!run && ACTIVE_RUN_STATUSES.includes(run.status);
            return (
              <li key={p.id} className={`pipe ${run ? `status-${run.status}` : ''}`}>
                <div className="pipe-main name-cell">
                  <Link to={`/pipelines/${p.id}`} className="row-title">
                    {p.name}
                  </Link>
                  <div className="pipe-meta">
                    <span>{plural(p.tasks.length, 'task')}</span>
                    <span>{plural(p.runCount, 'run')}</span>
                    {p.schedule ? <span className="tag">Runs {describeSchedule(p.schedule)}</span> : null}
                    {p.webhookToken ? <span className="tag">Webhook</span> : null}
                  </div>
                </div>

                <RunStrip pipeline={p} />

                <div className="pipe-latest">
                  {run ? (
                    <>
                      <div className="pipe-latest-top">
                        <Link to={`/runs/${run.id}`} className="badge-link" title={`Open run #${run.number}`}>
                          <StatusBadge status={run.status} note={`#${run.number}`} />
                        </Link>
                        <span className="muted small nowrap">
                          {run.startedAt === null ? (
                            `Queued ${formatRelative(run.createdAt, now)}`
                          ) : (
                            <>
                              {formatRelative(run.startedAt, now)}, {run.finishedAt === null ? 'running for' : 'took'}{' '}
                              <span className="num">{elapsed(run.startedAt, run.finishedAt, now)}</span>
                            </>
                          )}
                        </span>
                      </div>
                      <RunProgress run={run} />
                    </>
                  ) : (
                    <span className="muted">Never run</span>
                  )}
                </div>

                <div className="actions">
                  {/* Appears beside "Run" once that is pressed, so it must not
                      take the second half of a double-click. */}
                  {active ? (
                    <SettledButton
                      className="btn btn-danger"
                      onClick={() => (run!.cancelRequested ? undefined : act(p.id, () => api.cancelRun(run!.id)))}
                      aria-disabled={busy === p.id || run!.cancelRequested || undefined}
                      aria-label={`Cancel run #${run!.number} of ${p.name}`}
                    >
                      Cancel run
                    </SettledButton>
                  ) : null}
                  {/* The request is over in a few milliseconds, well inside a
                      double-click, so `busy` alone would let both halves start a run. */}
                  <SettledButton
                    settleAfterPress
                    className="btn"
                    onClick={() => act(p.id, () => api.startRun(p.id))}
                    aria-disabled={busy === p.id || undefined}
                    aria-label={`Run ${p.name}`}
                  >
                    ▶ Run
                  </SettledButton>
                  <button
                    className="btn btn-quiet btn-danger"
                    onClick={() => remove(p)}
                    aria-disabled={busy === p.id || undefined}
                    aria-label={`Delete ${p.name}`}
                    title="Delete pipeline"
                  >
                    Delete
                  </button>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </>
  );
}
