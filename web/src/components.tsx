import { type ComponentProps, type ReactNode, useLayoutEffect, useRef } from 'react';
import { Link } from 'react-router';
import type { RunStatus, RunSummary, TaskStatus } from '../../shared/types.ts';
import type { RequestError } from './api.ts';

type AnyStatus = RunStatus | TaskStatus;

// Status is never conveyed by colour alone: every badge has a glyph and a word.
const STATUS: Record<AnyStatus, { label: string; glyph: string }> = {
  queued: { label: 'Queued', glyph: '◷' },
  pending: { label: 'Pending', glyph: '◷' },
  running: { label: 'Running', glyph: '●' },
  succeeded: { label: 'Succeeded', glyph: '✓' },
  failed: { label: 'Failed', glyph: '✕' },
  skipped: { label: 'Skipped', glyph: '⤼' },
  cancelled: { label: 'Cancelled', glyph: '⊘' },
};

export const statusLabel = (status: AnyStatus) => STATUS[status].label;
export const statusGlyph = (status: AnyStatus) => STATUS[status].glyph;

export function StatusBadge({ status, note }: { status: AnyStatus; note?: string }) {
  return (
    <span className={`badge status-${status}`}>
      <span className="badge-glyph" aria-hidden="true">
        {STATUS[status].glyph}
      </span>
      {STATUS[status].label}
      {note ? <span className="badge-note">{note}</span> : null}
    </span>
  );
}

const PROGRESS_ORDER: TaskStatus[] = ['succeeded', 'failed', 'running', 'skipped', 'cancelled', 'pending'];

/** Segmented bar: one segment per task status, sized by task count. */
export function RunProgress({ run }: { run: RunSummary }) {
  const total = Object.values(run.taskCounts).reduce((sum, n) => sum + (n ?? 0), 0);
  const done = total - (run.taskCounts.pending ?? 0) - (run.taskCounts.running ?? 0);
  const parts = PROGRESS_ORDER.filter((s) => run.taskCounts[s]).map((s) => `${run.taskCounts[s]} ${statusLabel(s).toLowerCase()}`);
  return (
    <div className="progress" title={parts.join(', ')}>
      <div className="progress-bar" role="img" aria-label={`${done} of ${total} tasks finished: ${parts.join(', ')}`}>
        {PROGRESS_ORDER.map((status) =>
          run.taskCounts[status] ? (
            <span key={status} className={`progress-seg status-${status}`} style={{ flexGrow: run.taskCounts[status] }} />
          ) : null,
        )}
      </div>
      <span className="progress-text">
        {done}/{total}
      </span>
    </div>
  );
}

/** How long a button that has just appeared ignores presses: a little over a slow double-click. */
const SETTLE_MS = 500;

/**
 * A button for an action that shows up in answer to another press, often in
 * the same spot (Cancel where Run was, Turn off where Turn on was). The second
 * half of a double-click or double-tap, or a key that is still held down,
 * would otherwise land on it and undo what the first press did. So it ignores
 * presses for a moment after it appears, and key repeats always.
 * Give it a `key` of its own so it is a new element whenever it appears.
 *
 * With `settleAfterPress` it also ignores presses for the same moment after
 * each press it lets through, for a button that stays where it is and whose
 * action must not happen twice on a double-click (Run). The time is kept in
 * a ref, so it holds for a second press that arrives before any re-render.
 */
export function SettledButton({ onClick, onKeyDown, settleAfterPress = false, ...rest }: ComponentProps<'button'> & { settleAfterPress?: boolean }) {
  const appearedAt = useRef(0);
  useLayoutEffect(() => {
    appearedAt.current = performance.now();
  }, []);
  return (
    <button
      {...rest}
      onClick={(event) => {
        const now = performance.now();
        if (now - appearedAt.current < SETTLE_MS) return;
        if (settleAfterPress) appearedAt.current = now;
        onClick?.(event);
      }}
      onKeyDown={(event) => {
        // A held Enter presses the button again on every repeat.
        if (event.repeat && (event.key === 'Enter' || event.key === ' ')) event.preventDefault();
        onKeyDown?.(event);
      }}
    />
  );
}

export function ErrorNotice({ error, onDismiss }: { error: RequestError | null; onDismiss?: () => void }) {
  if (!error) return null;
  return (
    <div className="notice notice-error" role="alert">
      <div>
        <strong>{error.message}</strong>
        {error.details.length > 0 ? (
          <ul>
            {error.details.map((d) => (
              <li key={d}>{d}</li>
            ))}
          </ul>
        ) : null}
      </div>
      {onDismiss ? (
        <button className="btn btn-quiet" onClick={onDismiss} aria-label="Dismiss">
          ✕
        </button>
      ) : null}
    </div>
  );
}

export function Loading({ error, backLink = true }: { error: RequestError | null; backLink?: boolean }) {
  if (error) {
    return (
      <>
        <ErrorNotice error={error} />
        {backLink ? <Link to="/">Back to pipelines</Link> : null}
      </>
    );
  }
  return <p className="muted">Loading…</p>;
}

export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <h2>{title}</h2>
      {children}
    </div>
  );
}
