import { type RefObject, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router';
import type { RunDetail, ServerEvent, TaskRun } from '../../../shared/types.ts';
import { ACTIVE_RUN_STATUSES } from '../../../shared/types.ts';
import { api, type RequestError } from '../api.ts';
import { ErrorNotice, Loading, RunProgress, SettledButton, StatusBadge } from '../components.tsx';
import { Dag } from '../Dag.tsx';
import { elapsed, formatDuration, formatTime, triggerLabel } from '../format.ts';
import { ATTEMPT_LABEL, Timeline } from '../Timeline.tsx';
import { useActionError, useLiveResource, useNow } from '../live.ts';
import { describeTask } from './PipelinePage.tsx';

/** Plain-language explanation of where a task stands. */
function taskDetail(task: TaskRun, run: RunDetail): { text: string; tone: 'error' | 'warn' | 'muted' } {
  switch (task.status) {
    case 'failed':
      return { text: task.error ?? 'Failed without an error message.', tone: 'error' };
    case 'skipped':
    case 'cancelled':
      return { text: task.error ?? '', tone: 'warn' };
    case 'running':
      // While retrying, `error` holds the previous attempt's failure.
      return task.error ? { text: task.error, tone: 'warn' } : { text: describeTask(task), tone: 'muted' };
    case 'succeeded':
      return { text: task.output ?? '', tone: 'muted' };
    case 'pending': {
      const waitingOn = task.dependsOn.filter((d) => run.tasks.find((t) => t.taskId === d)?.status !== 'succeeded');
      if (waitingOn.length > 0) return { text: `Waiting for ${waitingOn.join(', ')}`, tone: 'muted' };
      return { text: task.error ?? 'Waiting for a free worker slot', tone: 'muted' };
    }
  }
}

/** JSON is shown indented; anything else as it came. Long responses are cut for display only. */
function prettyResult(result: string): string {
  let text = result;
  try {
    text = JSON.stringify(JSON.parse(result), null, 2);
  } catch {
    // Not JSON.
  }
  return text.length > 20_000 ? `${text.slice(0, 20_000)}\n… (${(text.length - 20_000).toLocaleString()} more characters not shown)` : text;
}

/**
 * The buttons in `group` change with `signature`. When the one that had
 * keyboard focus goes away, focus would fall back to the top of the document;
 * this puts it on `fallback` instead. Never on the button that took its place:
 * that one does something else, and a second press would trigger it.
 */
function useFocusFallback(signature: string, group: RefObject<HTMLElement | null>, fallback: RefObject<HTMLElement | null>) {
  const seen = useRef({ signature, hadFocus: false });
  if (seen.current.signature !== signature) {
    // Read before React removes the old buttons. Stays set across the
    // "Loading…" in between two runs, when there is nothing to focus yet.
    const hadFocus = seen.current.hadFocus || !!group.current?.contains(document.activeElement);
    seen.current = { signature, hadFocus };
  }
  useLayoutEffect(() => {
    if (!seen.current.hadFocus || !fallback.current) return;
    seen.current.hadFocus = false;
    // Only when focus was dropped, not when the user has moved it elsewhere.
    if (document.activeElement === null || document.activeElement === document.body) fallback.current.focus();
  }, [signature, group, fallback]);
}

export function RunPage() {
  const { id = '' } = useParams();
  const navigate = useNavigate();
  const { data: run, error: loadError } = useLiveResource<RunDetail>(
    `run:${id}`,
    () => api.getRun(id),
    (current, event: ServerEvent) => (event.type === 'run' && event.run.id === current.id ? event.run : current),
  );
  const [error, setError] = useActionError();
  const [busy, setBusy] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const active = !!run && ACTIVE_RUN_STATUSES.includes(run.status);
  const now = useNow(active);
  const retryable = run?.status === 'failed' || run?.status === 'cancelled';
  const heading = useRef<HTMLHeadingElement>(null);
  const actions = useRef<HTMLDivElement>(null);
  // Names the set of buttons in the head, so a change of set can be noticed.
  useFocusFallback(run ? `${run.id}:${active ? 'cancel' : retryable ? 'retry' : 'again'}` : '', actions, heading);
  const nodes = useMemo(
    () => run?.tasks.map((t) => ({ id: t.taskId, dependsOn: t.dependsOn, status: t.status })) ?? [],
    [run],
  );

  if (!run) return <Loading error={loadError} />;

  const act = async (action: () => Promise<void>) => {
    // Buttons stay focusable while their request is in flight (a disabled
    // button would drop keyboard focus), so a repeat press is ignored here.
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err as RequestError);
    } finally {
      setBusy(false);
    }
  };
  // The response is deliberately ignored: the event stream delivers the
  // result, and a response that arrives after a newer event would be stale.
  const cancel = () => (run.cancelRequested ? undefined : act(async () => void (await api.cancelRun(run.id))));
  const retryFailed = () => act(async () => void (await api.retryRun(run.id)));
  const runAgain = () =>
    act(async () => {
      const next = await api.startRun(run.pipelineId);
      navigate(`/runs/${next.id}`);
    });

  const select = (taskId: string) => {
    setSelected(taskId);
    document.getElementById(`task-${taskId}`)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  };

  const failed = run.tasks.filter((t) => t.status === 'failed');
  const notRun = run.tasks.filter((t) => t.status === 'skipped').length;

  return (
    <>
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/">Pipelines</Link> <span aria-hidden="true">/</span>{' '}
        <Link to={`/pipelines/${run.pipelineId}`}>{run.pipelineName}</Link> <span aria-hidden="true">/</span>{' '}
        <span>Run #{run.number}</span>
      </nav>
      <div className="page-head">
        <h1 ref={heading} tabIndex={-1}>
          Run #{run.number} <StatusBadge status={run.status} note={run.cancelRequested && active ? 'cancelling' : undefined} />
        </h1>
        <div className="head-actions" ref={actions}>
          {/* Each button has its own key, so React never turns one into another
              (which would hand keyboard focus to a different action), and each
              ignores presses for a moment after it appears. */}
          {active ? (
            <SettledButton key="cancel" className="btn btn-danger" onClick={cancel} aria-disabled={busy || run.cancelRequested || undefined}>
              Cancel run
            </SettledButton>
          ) : (
            <>
              {retryable ? (
                <SettledButton
                  key="retry"
                  className="btn"
                  onClick={retryFailed}
                  aria-disabled={busy || undefined}
                  title="Continue this run with the task settings it started with: tasks that succeeded are kept, the rest run again. To pick up edits to the pipeline, use Run again."
                >
                  ↻ Retry unfinished tasks
                </SettledButton>
              ) : null}
              <SettledButton key="again" className="btn btn-primary" onClick={runAgain} aria-disabled={busy || undefined} title="Start a new run from the beginning">
                ▶ Run again
              </SettledButton>
            </>
          )}
        </div>
      </div>
      <ErrorNotice error={error} onDismiss={() => setError(null)} />

      <dl className="facts card">
        <div>
          <dt>Started by</dt>
          <dd>{triggerLabel(run.trigger)}</dd>
        </div>
        <div>
          <dt>Queued</dt>
          <dd>{formatTime(run.createdAt)}</dd>
        </div>
        <div>
          <dt>Started</dt>
          <dd>{formatTime(run.startedAt)}</dd>
        </div>
        <div>
          <dt>Finished</dt>
          <dd>{formatTime(run.finishedAt)}</dd>
        </div>
        <div>
          <dt>Duration</dt>
          <dd className="num">{elapsed(run.startedAt, run.finishedAt, now)}</dd>
        </div>
        <div className="facts-wide">
          <dt>Tasks finished</dt>
          <dd>
            <RunProgress run={run} />
          </dd>
        </div>
      </dl>

      {failed.length > 0 ? (
        <section className="notice notice-error" aria-label="What went wrong">
          <div>
            <strong>
              {failed.length === 1 ? '1 task failed' : `${failed.length} tasks failed`}
              {notRun > 0 ? `, so ${notRun} downstream ${notRun === 1 ? 'task was' : 'tasks were'} skipped` : ''}
            </strong>
            <ul>
              {failed.map((t) => (
                <li key={t.taskId}>
                  <button className="link mono" onClick={() => select(t.taskId)}>
                    {t.taskId}
                  </button>
                  : {t.error}
                  {t.attempts > 1 ? ` (after ${t.attempts} attempts)` : ''}
                </li>
              ))}
            </ul>
          </div>
        </section>
      ) : null}

      <section className="card">
        <h2>Graph</h2>
        <Dag nodes={nodes} selected={selected} onSelect={select} />
      </section>

      {run.triggerBody !== undefined ? (
        <section className="card">
          <h2>Webhook payload</h2>
          <p className="muted small">
            What the request that started this run sent. Tasks read it as <code>{'{{trigger.body}}'}</code>.
          </p>
          <pre className="code">{run.triggerBody === null ? '(no JSON body)' : JSON.stringify(run.triggerBody, null, 2)}</pre>
        </section>
      ) : null}

      <section className="card">
        <h2>Timeline</h2>
        <Timeline run={run} now={now} selected={selected} onSelect={select} />
      </section>

      <section className="card">
        <h2>Tasks</h2>
        <div className="table-wrap">
          <table className="table">
            <thead>
              <tr>
                <th>Task</th>
                <th>Status</th>
                <th>Attempts</th>
                <th>Started</th>
                <th>Finished</th>
                <th>Duration</th>
                <th>Details</th>
              </tr>
            </thead>
            <tbody>
              {run.tasks.map((task) => {
                const detail = taskDetail(task, run);
                const ran = task.startedAt !== null;
                return (
                  <tr
                    key={task.taskId}
                    id={`task-${task.taskId}`}
                    className={selected === task.taskId ? 'is-selected' : undefined}
                    onClick={() => setSelected(task.taskId)}
                  >
                    <td className="mono">{task.taskId}</td>
                    <td>
                      <StatusBadge status={task.status} />
                    </td>
                    <td className="num nowrap">{ran ? `${task.attempts} of ${task.maxAttempts}` : '–'}</td>
                    <td className="nowrap">{formatTime(task.startedAt)}</td>
                    <td className="nowrap">{ran ? formatTime(task.finishedAt) : '–'}</td>
                    <td className="num nowrap">{elapsed(task.startedAt, task.finishedAt, now)}</td>
                    <td className="detail">
                      <span className={`detail-${detail.tone}`}>{detail.text}</span>
                      {task.result ? (
                        <details className="attempts">
                          <summary>Response ({task.result.length.toLocaleString()} characters)</summary>
                          <pre className="code">{prettyResult(task.result)}</pre>
                        </details>
                      ) : null}
                      {task.attemptLog.length > 1 ? (
                        <details className="attempts">
                          <summary>All {task.attemptLog.length} attempts</summary>
                          <ol>
                            {task.attemptLog.map((a) => (
                              <li key={a.number}>
                                {formatTime(a.startedAt)}: {ATTEMPT_LABEL[a.status]}
                                {a.finishedAt !== null ? ` after ${formatDuration(a.finishedAt - a.startedAt)}` : ''}
                                {a.error ? `. ${a.error}` : ''}
                              </li>
                            ))}
                          </ol>
                        </details>
                      ) : null}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </section>
    </>
  );
}
