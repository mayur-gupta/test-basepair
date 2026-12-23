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

import type { RunDetail, RunTrigger, TaskRun, TaskType } from '../shared/types.ts';
import { sleep, type TaskHandler } from './handlers.ts';
import type { Store } from './store.ts';

export interface EngineOptions {
  /** Upper bound on tasks executing at once, across all runs. */
  maxConcurrentTasks: number;
  /** Wait before retry n is `retryBaseDelayMs * 2^(n-1)`. */
  retryBaseDelayMs: number;
  now: () => number;
}

const DEFAULTS: EngineOptions = { maxConcurrentTasks: 4, retryBaseDelayMs: 500, now: Date.now };

type AttemptResult = { ok: true; output: string | null } | { ok: false; error: string };

const UNMET: Partial<Record<TaskRun['status'], string>> = {
  failed: 'failed',
  skipped: 'was skipped',
  cancelled: 'was cancelled',
};

export class Engine {
  private options: EngineOptions;
  /** Tasks whose handler is in flight, keyed by `runId/taskId`. */
  private inFlight = new Map<string, AbortController>();
  private listeners = new Set<(run: RunDetail) => void>();
  private idleWaiters: Array<() => void> = [];

  constructor(
    private store: Store,
    private handlers: Partial<Record<TaskType, TaskHandler>>,
    options: Partial<EngineOptions> = {},
  ) {
    this.options = { ...DEFAULTS, ...options };
  }

  /** Subscribe to "this run changed" notifications. Returns an unsubscribe function. */
  onRunChanged(listener: (run: RunDetail) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Queue a new run of the pipeline. */
  enqueue(pipelineId: string, trigger: RunTrigger = 'manual'): RunDetail | null {
    const pipeline = this.store.getPipeline(pipelineId);
    if (!pipeline) return null;
    const run = this.store.createRun(pipeline, this.options.now(), trigger);
    this.publish(run.id);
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
    if (!this.store.requeueUnfinishedTasks(runId)) return false;
    this.publish(runId);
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

  private publish(runId: string): void {
    const run = this.store.getRun(runId);
    if (!run) return;
    for (const listener of this.listeners) {
      try {
        listener(run);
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
        if (this.advance(runId)) this.publish(runId);
      } catch (err) {
        console.error(`failed to advance run ${runId}`, err);
      }
    }
    if (this.idleWaiters.length > 0 && this.isIdle()) {
      for (const resolve of this.idleWaiters.splice(0)) resolve();
    }
  }

  /** Returns true if the run's stored state changed. */
  private advance(runId: string): boolean {
    const run = this.store.getRun(runId);
    if (!run) return false;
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
    return changed;
  }

  /** Runs one task to a terminal state, retrying as configured. Never throws. */
  private async execute(runId: string, task: TaskRun, firstAttempt: number): Promise<void> {
    const key = `${runId}/${task.taskId}`;
    const cancel = new AbortController();
    this.inFlight.set(key, cancel);
    const finish = (status: 'succeeded' | 'failed' | 'cancelled', result: { error?: string; output?: string | null }) =>
      this.store.finishTask(runId, task.taskId, status, result, this.options.now());

    try {
      for (let attempt = firstAttempt; ; attempt++) {
        const attemptId = this.store.beginAttempt(runId, task.taskId, this.options.now());
        const result = await this.attempt(task, attempt, cancel.signal);
        this.store.endAttempt(
          attemptId,
          result.ok ? 'succeeded' : cancel.signal.aborted ? 'cancelled' : 'failed',
          result.ok ? null : result.error,
          this.options.now(),
        );
        if (result.ok) {
          finish('succeeded', { output: result.output });
          break;
        }
        if (cancel.signal.aborted) {
          finish('cancelled', { error: 'Cancelled while running.' });
          break;
        }
        if (attempt >= task.maxAttempts) {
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
        finish('failed', { error: `Internal error: ${describe(err)}` });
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

  /** One attempt, bounded by the task timeout and by cancellation. */
  private async attempt(task: TaskRun, attempt: number, cancel: AbortSignal): Promise<AttemptResult> {
    const handler = this.handlers[task.type];
    if (!handler) return { ok: false, error: `No handler is registered for task type "${task.type}".` };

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
      const output = await Promise.race([Promise.resolve().then(() => handler(task.config, { signal, attempt })), aborted]);
      return { ok: true, output: typeof output === 'string' ? output.slice(0, 2000) : null };
    } catch (err) {
      if (timeout.aborted && !cancel.aborted) return { ok: false, error: `Timed out after ${task.timeoutMs} ms.` };
      return { ok: false, error: describe(err) };
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

function describe(err: unknown): string {
  const message = err instanceof Error ? err.message || err.name : String(err);
  const cause = err instanceof Error && err.cause instanceof Error ? ` (${err.cause.message})` : '';
  return `${message}${cause}`.slice(0, 2000);
}
