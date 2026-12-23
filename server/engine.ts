// The execution engine: decides which tasks may run, runs them, and records
// every outcome.
//
// Design notes
// - All state lives in the store. `schedule()` re-derives what to do next from
//   the database each time, so it is safe to call at any moment and as often
//   as needed (after a task ends, after a cancel, after a restart).
// - `schedule()` is fully synchronous (the store is synchronous), so two
//   passes can never interleave and start the same task twice.
// - A task's handler is the only untrusted code. Whatever it does (throw,
//   reject, hang, ignore cancellation) the task still ends in a terminal state.

import { ExpressionError, renderValue, type Scope } from '../shared/expressions.ts';
import type { RunDetail, RunStatus, RunTrigger, TaskRun, TaskType } from '../shared/types.ts';
import { RESULT_LIMIT_BYTES, sleep, type TaskHandler } from './handlers.ts';
import type { Store } from './store.ts';

export interface EngineOptions {
  /** Upper bound on tasks executing at once, across all runs. */
  maxConcurrentTasks: number;
  /** Wait before retry n is `retryBaseDelayMs * 2^(n-1)`. */
  retryBaseDelayMs: number;
  now: () => number;
  /** Looks up a stored secret for {{secrets.NAME}}; null if there is none. */
  resolveSecret: (name: string) => string | null;
}

/** Called with the run as it is now and the status it had before this change (null for a new run). */
export type RunListener = (run: RunDetail, previousStatus: RunStatus | null) => void;

const DEFAULTS: EngineOptions = { maxConcurrentTasks: 4, retryBaseDelayMs: 500, now: Date.now, resolveSecret: () => null };

type AttemptResult =
  | { ok: true; output: string | null; result: string | null }
  /** `final`: trying again cannot help, so the retry budget is not used. */
  | { ok: false; error: string; final?: boolean };

const REDACTED = '••••••';
const ERROR_LIMIT = 2000;

/**
 * The ways one character of a secret can come back: as it is, as JSON writes
 * it (\" or \n), and percent-encoded as a URL writes it (%22 or %0A, or "+"
 * for a space). Which characters a URL encodes depends on where in the URL
 * they are, so a secret is matched with each character in any of these ways.
 * Longest first, so "%25" is not read as a bare "%".
 */
function characterForms(character: string): string[] {
  const percent = [...Buffer.from(character, 'utf8')].map((byte) => `%${byte.toString(16).padStart(2, '0')}`).join('');
  const forms = new Set([character, JSON.stringify(character).slice(1, -1), percent, percent.toUpperCase()]);
  if (character === ' ') forms.add('+');
  return [...forms].sort((a, b) => b.length - a.length);
}

const escapeRegExp = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Where the start of a secret begins if the text ends partway through one,
 * or -1. The earliest such place, so that as much as possible is hidden.
 */
function cutSecretStart(text: string, forms: string[][]): number {
  const longest = forms.reduce((sum, options) => sum + options[0].length, 0);
  for (let start = Math.max(0, text.length - longest); start < text.length; start++) {
    let position = start;
    for (const options of forms) {
      const written = options.find((form) => text.startsWith(form, position));
      if (written) {
        position += written.length;
      } else {
        // The cut may fall inside one character's encoding ("%2" of "%22").
        const rest = text.slice(position);
        if (rest && options.some((form) => form.startsWith(rest))) position = text.length;
        break;
      }
      if (position >= text.length) break;
    }
    if (position >= text.length) return start;
  }
  return -1;
}

/**
 * Blanks out secret values, however their characters were written (see
 * `characterForms`). With `cutOff`, the text was shortened and may end
 * partway through a secret, so the start of one at the very end goes too.
 */
export function redactSecrets(text: string, secrets: Iterable<string>, cutOff = false): string {
  // Longest first, so a secret that contains another is hidden whole.
  const all = [...secrets].filter(Boolean).sort((a, b) => b.length - a.length).map((secret) => [...secret].map(characterForms));
  for (const forms of all) {
    const pattern = forms.map((options) => `(?:${options.map(escapeRegExp).join('|')})`).join('');
    text = text.replace(new RegExp(pattern, 'g'), REDACTED);
  }
  if (!cutOff) return text;
  for (const forms of all) {
    const start = cutSecretStart(text, forms);
    if (start >= 0) return text.slice(0, start) + REDACTED;
  }
  return text;
}

const UNMET: Partial<Record<TaskRun['status'], string>> = {
  failed: 'failed',
  skipped: 'was skipped',
  cancelled: 'was cancelled',
};

export class Engine {
  private options: EngineOptions;
  /** Tasks whose handler is in flight, keyed by `runId/taskId`. */
  private inFlight = new Map<string, AbortController>();
  private listeners = new Set<RunListener>();
  private idleWaiters: Array<() => void> = [];

  constructor(
    private store: Store,
    private handlers: Partial<Record<TaskType, TaskHandler>>,
    options: Partial<EngineOptions> = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Subscribe to "this run changed" notifications. Returns an unsubscribe function. */
  onRunChanged(listener: RunListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queue a new run of the pipeline. */
  enqueue(pipelineId: string, trigger: RunTrigger = 'manual', triggerBody?: unknown): RunDetail | null {
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return null;
    const run = this.store.createRun(pipeline, this.options.now(), trigger, triggerBody);
    this.publish(run.id, null);
    this.schedule();
    return this.store.getRun(run.id);
  }

  /** Stop a run: unstarted tasks are cancelled, running ones are aborted. */
  cancel(runId: string): boolean {
    const applied = this.store.requestCancel(runId, this.options.now());
    if (!applied) return false;
    for (const [key, controller] of this.inFlight) {
      if (key.startsWith(`${runId}/`)) controller.abort(new Error('Run cancelled.'));
    }
    this.publish(runId);
    this.schedule();
    return true;
  }

  /**
   * Resume a failed or cancelled run from where it stopped: tasks that
   * succeeded are kept, the rest run again in the same run.
   */
  retryFailed(runId: string): boolean {
    const before = this.store.getRun(runId)?.status;
    if (!this.store.requeueUnfinishedTasks(runId)) return false;
    this.publish(runId, before);
    this.schedule();
    return true;
  }

  /** Call once at startup: resume runs that were active when the process died. */
  recover(): number {
    const requeued = this.store.requeueInterruptedTasks(this.options.now());
    this.schedule();
    return requeued;
  }

  /** Resolves when nothing is queued or running. */
  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private isIdle(): boolean {
    return this.inFlight.size === 0 && this.store.activeRunIds().length === 0;
  }

  /**
   * Tells listeners the run changed. `previousStatus` is the status it had
   * before the change (null for a new run); leave it out when the change did
   * not touch the run's status.
   */
  private publish(runId: string, previousStatus?: RunStatus | null): void {
    const run = this.store.getRun(runId);
    if (!run) return;
    const previous = previousStatus === undefined ? run.status : previousStatus;
    for (const listener of this.listeners) {
      try {
        listener(run, previous);
      } catch (err) {
        console.error('run listener failed', err);
      }
    }
  }

  /** Advance every active run as far as it can go right now. */
  schedule(): void {
    // Oldest run first, so earlier runs get free slots before later ones.
    for (const runId of this.store.activeRunIds()) {
      try {
        const before = this.advance(runId);
        if (before !== null) this.publish(runId, before);
      } catch (err) {
        console.error(`failed to advance run ${runId}`, err);
      }
    }
    if (this.idleWaiters.length > 0 && this.isIdle()) {
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  /** Returns the status the run had on the way in if its stored state changed, otherwise null. */
  private advance(runId: string): RunStatus | null {
    const run = this.store.getRun(runId);
    if (!run) return null;
    const before = run.status;
    const now = this.options.now();
    const byId = new Map(run.tasks.map((t) => [t.taskId, t]));
    let changed = false;

    // 0. A task marked "running" that this process is not executing was
    //    orphaned: its result could not be written (a database error at the
    //    wrong moment). Fail it rather than leave the run waiting forever.
    for (const task of run.tasks) {
      if (task.status !== 'running' || this.inFlight.has(`${runId}/${task.taskId}`)) continue;
      const error = 'Internal error: the result of this task could not be recorded.';
      if (this.store.finishTask(runId, task.taskId, 'failed', { error }, now)) {
        task.status = 'failed';
        changed = true;
      }
    }

    // 1. A task whose dependency did not succeed can never run. Mark it
    //    skipped, and repeat so the skip flows down the whole branch.
    //    Branches that do not depend on the failure are left alone.
    for (let progressed = true; progressed; ) {
      progressed = false;
      for (const task of run.tasks) {
        if (task.status !== 'pending') continue;
        const blocker = task.dependsOn.map((d) => byId.get(d)!).find((d) => UNMET[d.status]);
        if (!blocker) continue;
        const reason = `Skipped: upstream task "${blocker.taskId}" ${UNMET[blocker.status]}.`;
        if (this.store.skipTask(runId, task.taskId, reason, now)) {
          task.status = 'skipped';
          progressed = changed = true;
        }
      }
    }

    // 2. Start every task whose dependencies have all succeeded, up to the
    //    global concurrency limit. Independent tasks start in the same pass,
    //    which is what makes them run concurrently.
    for (const task of run.tasks) {
      if (run.cancelRequested) break;
      if (this.inFlight.size >= this.options.maxConcurrentTasks) break;
      if (task.status !== 'pending') continue;
      if (!task.dependsOn.every((d) => byId.get(d)!.status === 'succeeded')) continue;
      if (!this.store.startTask(runId, task.taskId, now)) continue;
      if (run.status === 'queued' && this.store.markRunRunning(runId, now)) run.status = 'running';
      const attempt = task.attempts + 1;
      task.status = 'running';
      changed = true;
      void this.execute(runId, task, attempt);
    }

    // 3. Nothing left to do: settle the run.
    if (run.tasks.every((t) => t.status !== 'pending' && t.status !== 'running')) {
      const status = run.cancelRequested
        ? 'cancelled'
        : run.tasks.some((t) => t.status === 'failed')
          ? 'failed'
          : 'succeeded';
      if (this.store.finishRun(runId, status, now)) changed = true;
    }
    return changed ? before : null;
  }

  /** Runs one task to a terminal state, retrying as configured. Never throws. */
  private async execute(runId: string, task: TaskRun, firstAttempt: number): Promise<void> {
    const key = `${runId}/${task.taskId}`;
    const cancel = new AbortController();
    this.inFlight.set(key, cancel);
    const finish = (
      status: 'succeeded' | 'failed' | 'cancelled',
      result: { error?: string; output?: string | null; result?: string | null },
    ) =>
      this.store.finishTask(runId, task.taskId, status, result, this.options.now());

    try {
      for (let attempt = firstAttempt; ; attempt++) {
        const attemptId = this.store.beginAttempt(runId, task.taskId, this.options.now());
        const result = await this.attempt(runId, task, attempt, cancel.signal);
        this.store.endAttempt(
          attemptId,
          result.ok ? 'succeeded' : cancel.signal.aborted ? 'cancelled' : 'failed',
          result.ok ? null : result.error,
          this.options.now(),
        );
        if (result.ok) {
          finish('succeeded', { output: result.output, result: result.result });
          break;
        }
        if (cancel.signal.aborted) {
          finish('cancelled', { error: 'Cancelled while running.' });
          break;
        }
        if (attempt >= task.maxAttempts || result.final) {
          finish('failed', { error: result.error });
          break;
        }
        this.store.retryTask(runId, task.taskId, `Attempt ${attempt} failed: ${result.error} Retrying.`);
        this.publish(runId);
        try {
          await sleep(this.options.retryBaseDelayMs * 2 ** (attempt - firstAttempt), cancel.signal);
        } catch {
          finish('cancelled', { error: 'Cancelled while waiting to retry.' });
          break;
        }
      }
    } catch (err) {
      // Reaching here means the engine or the store misbehaved, not the task.
      // Still refuse to leave the task stuck in "running".
      console.error(`internal error while executing ${key}`, err);
      try {
        finish('failed', { error: `Internal error: ${describe(err)}`.slice(0, ERROR_LIMIT) });
      } catch (storeErr) {
        console.error(`could not record failure of ${key}`, storeErr);
      }
    } finally {
      this.inFlight.delete(key);
      // Nothing awaits this promise, so an error escaping here would be an
      // unhandled rejection and take the whole process down.
      try {
        this.publish(runId);
        this.schedule();
      } catch (err) {
        console.error(`failed to schedule after ${key}`, err);
      }
    }
  }

  /** What expressions in a task of this run can refer to. */
  private scopeFor(runId: string): Scope {
    const run = this.store.getRun(runId);
    if (!run) throw new Error('The run no longer exists.');
    const succeeded = new Map(run.tasks.filter((t) => t.status === 'succeeded').map((t) => [t.taskId, t.result]));
    return {
      taskIds: run.tasks.map((t) => t.taskId),
      taskOutput: (taskId) => succeeded.get(taskId),
      triggerBody: run.triggerBody,
      secret: this.options.resolveSecret,
      run: { id: run.id, number: run.number },
    };
  }

  /** One attempt, bounded by the task timeout and by cancellation. */
  private async attempt(runId: string, task: TaskRun, attempt: number, cancel: AbortSignal): Promise<AttemptResult> {
    const handler = this.handlers[task.type];
    if (!handler) return { ok: false, error: `No handler is registered for task type "${task.type}".`, final: true };

    // Fill in {{expressions}} now, when upstream outputs exist. Secret values
    // that were inserted must never be stored, so anything the task reports
    // back has them blanked out.
    const secretsUsed = new Set<string>();
    const redact = (text: string, cutOff = false) => redactSecrets(text, secretsUsed, cutOff);
    let config: TaskRun['config'];
    try {
      config = renderValue(task.config, this.scopeFor(runId), secretsUsed);
    } catch (err) {
      const reason = err instanceof ExpressionError ? err.message : describe(err);
      return { ok: false, error: redact(reason).slice(0, ERROR_LIMIT), final: true };
    }

    const timeout = AbortSignal.timeout(task.timeoutMs);
    const signal = AbortSignal.any([cancel, timeout]);
    let onAbort!: () => void;
    // Racing against the signal means a handler that ignores it cannot hold
    // the run hostage: the attempt ends when the signal fires either way.
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(signal.reason);
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      const returned = await Promise.race([Promise.resolve().then(() => handler(config, { signal, attempt, redact })), aborted]);
      const summary = typeof returned === 'string' ? returned : returned ? returned.summary : null;
      const result = returned && typeof returned === 'object' ? returned.result : null;
      return {
        ok: true,
        output: summary === null ? null : redact(summary).slice(0, 2000),
        // Room for the mark that replaces a secret cut off at the size limit.
        result: result === null ? null : redact(result).slice(0, RESULT_LIMIT_BYTES + REDACTED.length),
      };
    } catch (err) {
      if (timeout.aborted && !cancel.aborted) return { ok: false, error: `Timed out after ${task.timeoutMs} ms.` };
      // Redact first: shortening first could cut a secret in two and leave half.
      return { ok: false, error: redact(describe(err)).slice(0, ERROR_LIMIT) };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function describe(err: unknown): string {
  // Callers redact secrets from the returned text, then shorten it.
  const message = err instanceof Error ? err.message || err.name : String(err);
  const cause = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
  return `${message}${cause}`;
}
