// SQLite persistence. This is the single source of truth for pipeline and run
// state: the engine keeps no state of its own beyond "which handlers are
// in flight right now", so a restart can always pick up from here.
//
// Every state transition is a guarded UPDATE (`... WHERE status = <expected>`)
// and reports whether it applied. A late or duplicate write therefore cannot
// overwrite a terminal state.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync as Database, SQLInputValue } from 'node:sqlite';
import type {
  Pipeline,
  PipelineListItem,
  RunDetail,
  RunStatus,
  RunSummary,
  TaskDefinition,
  TaskRun,
  TaskStatus,
} from '../shared/types.ts';

// Loaded lazily (not via a static import) so the "experimental" warning filter
// in index.ts is installed before Node loads the module.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS pipelines (
    id          TEXT PRIMARY KEY,
    name        TEXT NOT NULL,
    tasks       TEXT NOT NULL,
    created_at  INTEGER NOT NULL
  );

  CREATE TABLE IF NOT EXISTS runs (
    id                TEXT PRIMARY KEY,
    pipeline_id       TEXT NOT NULL REFERENCES pipelines(id) ON DELETE CASCADE,
    number            INTEGER NOT NULL,
    status            TEXT NOT NULL,
    cancel_requested  INTEGER NOT NULL DEFAULT 0,
    created_at        INTEGER NOT NULL,
    started_at        INTEGER,
    finished_at       INTEGER,
    UNIQUE (pipeline_id, number)
  );
  CREATE INDEX IF NOT EXISTS runs_by_status ON runs (status, created_at);

  -- A run carries its own copy of the task graph, so the run stays readable
  -- and executable no matter what later happens to the pipeline definition.
  CREATE TABLE IF NOT EXISTS task_runs (
    run_id        TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    task_id       TEXT NOT NULL,
    position      INTEGER NOT NULL,
    type          TEXT NOT NULL,
    config        TEXT NOT NULL,
    depends_on    TEXT NOT NULL,
    status        TEXT NOT NULL,
    attempts      INTEGER NOT NULL DEFAULT 0,
    max_attempts  INTEGER NOT NULL,
    timeout_ms    INTEGER NOT NULL,
    started_at    INTEGER,
    finished_at   INTEGER,
    error         TEXT,
    output        TEXT,
    PRIMARY KEY (run_id, task_id)
  );

  CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
`;

type Row = Record<string, any>;

const newId = () => randomBytes(6).toString('base64url');

export class Store {
  private db: Database;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.db.prepare(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.db.prepare(sql).get(...params) as Row | undefined;
  }

  /** Runs a statement and reports whether it changed any row. */
  private run(sql: string, ...params: SQLInputValue[]): boolean {
    return Number(this.db.prepare(sql).run(...params).changes) > 0;
  }

  /** All-or-nothing: either every write in `fn` lands, or none does. */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  // ---- meta -------------------------------------------------------------

  getMeta(key: string): string | null {
    return this.get('SELECT value FROM meta WHERE key = ?', key)?.value ?? null;
  }

  setMeta(key: string, value: string): void {
    this.run('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value', key, value);
  }

  // ---- pipelines --------------------------------------------------------

  createPipeline(name: string, tasks: TaskDefinition[], now: number): Pipeline {
    const pipeline: Pipeline = { id: newId(), name, tasks, createdAt: now };
    this.run(
      'INSERT INTO pipelines (id, name, tasks, created_at) VALUES (?, ?, ?, ?)',
      pipeline.id,
      name,
      JSON.stringify(tasks),
      now,
    );
    return pipeline;
  }

  getPipeline(id: string): Pipeline | null {
    const row = this.get('SELECT * FROM pipelines WHERE id = ?', id);
    return row ? toPipeline(row) : null;
  }

  listPipelines(): PipelineListItem[] {
    return this.all('SELECT * FROM pipelines ORDER BY created_at DESC, rowid DESC').map((row) => {
      const pipeline = toPipeline(row);
      const runs = this.listRuns(pipeline.id, 1);
      const count = this.get('SELECT COUNT(*) AS n FROM runs WHERE pipeline_id = ?', pipeline.id);
      return { ...pipeline, runCount: Number(count?.n ?? 0), latestRun: runs[0] ?? null };
    });
  }

  hasActiveRuns(pipelineId: string): boolean {
    return !!this.get(
      "SELECT 1 FROM runs WHERE pipeline_id = ? AND status IN ('queued', 'running') LIMIT 1",
      pipelineId,
    );
  }

  /** Deletes the pipeline and, through the foreign keys, its run history. */
  deletePipeline(id: string): boolean {
    return this.run('DELETE FROM pipelines WHERE id = ?', id);
  }

  // ---- runs -------------------------------------------------------------

  createRun(pipeline: Pipeline, now: number): RunDetail {
    const id = newId();
    this.transaction(() => {
      const next = this.get('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM runs WHERE pipeline_id = ?', pipeline.id);
      this.run(
        "INSERT INTO runs (id, pipeline_id, number, status, created_at) VALUES (?, ?, ?, 'queued', ?)",
        id,
        pipeline.id,
        Number(next!.n),
        now,
      );
      pipeline.tasks.forEach((task, position) => {
        this.run(
          `INSERT INTO task_runs (run_id, task_id, position, type, config, depends_on, status, max_attempts, timeout_ms)
           VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
          id,
          task.id,
          position,
          task.type,
          JSON.stringify(task.config),
          JSON.stringify(task.dependsOn),
          task.retries + 1,
          task.timeoutMs,
        );
      });
    });
    return this.getRun(id)!;
  }

  private static RUN_SELECT = `
    SELECT runs.*, pipelines.name AS pipeline_name
    FROM runs JOIN pipelines ON pipelines.id = runs.pipeline_id`;

  private toSummary(row: Row): RunSummary {
    const taskCounts: RunSummary['taskCounts'] = {};
    for (const c of this.all('SELECT status, COUNT(*) AS n FROM task_runs WHERE run_id = ? GROUP BY status', row.id)) {
      taskCounts[c.status as TaskStatus] = Number(c.n);
    }
    return {
      id: row.id,
      pipelineId: row.pipeline_id,
      pipelineName: row.pipeline_name,
      number: Number(row.number),
      status: row.status,
      cancelRequested: !!row.cancel_requested,
      createdAt: Number(row.created_at),
      startedAt: nullableNumber(row.started_at),
      finishedAt: nullableNumber(row.finished_at),
      taskCounts,
    };
  }

  getRun(id: string): RunDetail | null {
    const row = this.get(`${Store.RUN_SELECT} WHERE runs.id = ?`, id);
    if (!row) return null;
    const tasks = this.all('SELECT * FROM task_runs WHERE run_id = ? ORDER BY position', id).map(toTaskRun);
    return { ...this.toSummary(row), tasks };
  }

  listRuns(pipelineId: string, limit = 50): RunSummary[] {
    return this.all(`${Store.RUN_SELECT} WHERE runs.pipeline_id = ? ORDER BY runs.number DESC LIMIT ?`, pipelineId, limit).map(
      (row) => this.toSummary(row),
    );
  }

  /** Queued and running runs, oldest first: this ordering is the queue. */
  activeRunIds(): string[] {
    return this.all("SELECT id FROM runs WHERE status IN ('queued', 'running') ORDER BY created_at, rowid").map(
      (r) => r.id as string,
    );
  }

  markRunRunning(runId: string, now: number): boolean {
    return this.run("UPDATE runs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'", now, runId);
  }

  finishRun(runId: string, status: RunStatus, now: number): boolean {
    return this.run(
      "UPDATE runs SET status = ?, finished_at = ? WHERE id = ? AND status IN ('queued', 'running')",
      status,
      now,
      runId,
    );
  }

  /**
   * Flags the run as cancelled and cancels everything that has not started.
   * Tasks that are mid-flight are left for the engine to abort.
   */
  requestCancel(runId: string, now: number): boolean {
    return this.transaction(() => {
      const applied = this.run(
        "UPDATE runs SET cancel_requested = 1 WHERE id = ? AND status IN ('queued', 'running') AND cancel_requested = 0",
        runId,
      );
      if (applied) {
        this.run(
          "UPDATE task_runs SET status = 'cancelled', finished_at = ?, error = 'Run was cancelled before this task started.' WHERE run_id = ? AND status = 'pending'",
          now,
          runId,
        );
      }
      return applied;
    });
  }

  // ---- task transitions -------------------------------------------------

  /** pending → running (first attempt of this execution). */
  startTask(runId: string, taskId: string, now: number): boolean {
    return this.run(
      `UPDATE task_runs SET status = 'running', attempts = attempts + 1, started_at = COALESCE(started_at, ?)
       WHERE run_id = ? AND task_id = ? AND status = 'pending'`,
      now,
      runId,
      taskId,
    );
  }

  /** running → running: a failed attempt is being retried. */
  retryTask(runId: string, taskId: string, error: string): boolean {
    return this.run(
      "UPDATE task_runs SET attempts = attempts + 1, error = ? WHERE run_id = ? AND task_id = ? AND status = 'running'",
      error,
      runId,
      taskId,
    );
  }

  /** running → succeeded | failed | cancelled. */
  finishTask(
    runId: string,
    taskId: string,
    status: Extract<TaskStatus, 'succeeded' | 'failed' | 'cancelled'>,
    result: { error?: string | null; output?: string | null },
    now: number,
  ): boolean {
    return this.run(
      `UPDATE task_runs SET status = ?, finished_at = ?, error = ?, output = ?
       WHERE run_id = ? AND task_id = ? AND status = 'running'`,
      status,
      now,
      result.error ?? null,
      result.output ?? null,
      runId,
      taskId,
    );
  }

  /** pending → skipped: an upstream task did not succeed. */
  skipTask(runId: string, taskId: string, reason: string, now: number): boolean {
    return this.run(
      "UPDATE task_runs SET status = 'skipped', finished_at = ?, error = ? WHERE run_id = ? AND task_id = ? AND status = 'pending'",
      now,
      reason,
      runId,
      taskId,
    );
  }

  /**
   * After a restart nothing is actually executing, so any task still marked
   * "running" was cut off mid-attempt. Put those back in the queue; the
   * interrupted attempt does not count against the retry budget.
   */
  requeueInterruptedTasks(): number {
    const result = this.db
      .prepare(
        `UPDATE task_runs
         SET status = 'pending', attempts = MAX(attempts - 1, 0),
             error = 'Interrupted by a server restart; re-queued.'
         WHERE status = 'running'`,
      )
      .run();
    return Number(result.changes);
  }
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function toPipeline(row: Row): Pipeline {
  return { id: row.id, name: row.name, tasks: JSON.parse(row.tasks), createdAt: Number(row.created_at) };
}

function toTaskRun(row: Row): TaskRun {
  return {
    taskId: row.task_id,
    type: row.type,
    config: JSON.parse(row.config),
    dependsOn: JSON.parse(row.depends_on),
    status: row.status,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    timeoutMs: Number(row.timeout_ms),
    startedAt: nullableNumber(row.started_at),
    finishedAt: nullableNumber(row.finished_at),
    error: row.error ?? null,
    output: row.output ?? null,
  };
}
