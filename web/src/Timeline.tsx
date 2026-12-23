// When each task ran, on a shared time axis. Overlapping bars are tasks that
// ran at the same time; several bars in one row are attempts of one task.

import type { AttemptStatus, RunDetail, TaskStatus } from '../../shared/types.ts';
import { formatDuration } from './format.ts';

const BAR_STATUS: Record<AttemptStatus, TaskStatus> = {
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'cancelled',
};

const ATTEMPT_LABEL: Record<AttemptStatus, string> = {
  running: 'running',
  succeeded: 'succeeded',
  failed: 'failed',
  cancelled: 'cancelled',
  interrupted: 'interrupted by a restart',
};

export function Timeline({
  run,
  now,
  selected,
  onSelect,
}: {
  run: RunDetail;
  now: number;
  selected: string | null;
  onSelect: (taskId: string) => void;
}) {
  const attempts = run.tasks.flatMap((t) => t.attemptLog);
  if (attempts.length === 0) return <p className="muted">No task has started yet.</p>;

  const start = Math.min(...attempts.map((a) => a.startedAt));
  const end = Math.max(...attempts.map((a) => a.finishedAt ?? now));
  const span = Math.max(end - start, 1);
  const pct = (ms: number) => `${(ms / span) * 100}%`;

  return (
    <div className="timeline">
      {run.tasks.map((task) => (
        <button
          type="button"
          key={task.taskId}
          className={`timeline-row ${selected === task.taskId ? 'is-selected' : ''}`}
          onClick={() => onSelect(task.taskId)}
          aria-label={`${task.taskId}: ${task.attemptLog.length} ${task.attemptLog.length === 1 ? 'attempt' : 'attempts'}`}
        >
          <span className="timeline-label mono">{task.taskId}</span>
          <span className="timeline-track">
            {task.attemptLog.map((attempt) => {
              const duration = (attempt.finishedAt ?? now) - attempt.startedAt;
              return (
                <span
                  key={attempt.number}
                  className={`timeline-bar status-${BAR_STATUS[attempt.status]}`}
                  style={{ left: pct(attempt.startedAt - start), width: `max(3px, ${pct(duration)})` }}
                  title={`${task.taskId}, attempt ${attempt.number}: ${ATTEMPT_LABEL[attempt.status]}, ${formatDuration(duration)}`}
                />
              );
            })}
          </span>
        </button>
      ))}
      <div className="timeline-row timeline-axis" aria-hidden="true">
        <span className="timeline-label" />
        <span className="timeline-track">
          <span>{formatDuration(0)}</span>
          <span>{formatDuration(span / 2)}</span>
          <span>{formatDuration(span)}</span>
        </span>
      </div>
    </div>
  );
}

export { ATTEMPT_LABEL };
