// SQLite persistence. This is the single source of truth for pipeline and run
// state: the engine keeps no state of its own beyond "which handlers are
// in flight right now", so a restart can always pick up from here.
//
// Every state transition is a guarded UPDATE (`... WHERE status = <expected>`)
// and reports whether it applied. A late or duplicate write therefore cannot
// overwrite a terminal state.

import { randomBytes } from 'node:crypto';
import type { DatabaseSync as Database, SQLInputValue, StatementSync } from 'node:sqlite';
import type {
  Pipeline,
  PipelineListItem,
  RunDetail,
  RunPage,
  RunStatus,
  RunSummary,
  RunTrigger,
  Schedule,
  SecretInfo,
  TaskAttempt,
  TaskDefinition,
  TaskRun,
  TaskStatus,
} from '../shared/types.ts';

// Loaded lazily (not via a static import) so the "experimental" warning filter
// in index.ts is installed before Node loads the module.
const { DatabaseSync } = process.getBuiltinModule('node:sqlite');

// Schema changes are appended here and never edited: a database records how
// many of these it has applied (PRAGMA user_version) and runs the rest on open.
const MIGRATIONS: string[] = [
  `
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
  `,
  `
  -- Schedules: run a pipeline every N seconds.
  ALTER TABLE pipelines ADD COLUMN schedule_every_s INTEGER;
  ALTER TABLE pipelines ADD COLUMN next_run_at INTEGER;

  ALTER TABLE runs ADD COLUMN triggered_by TEXT NOT NULL DEFAULT 'manual';
  CREATE INDEX runs_by_created ON runs (created_at);

  -- One row per execution attempt, so earlier failures stay visible after a
  -- retry succeeds or a failed run is resumed.
  CREATE TABLE task_attempts (
    id           INTEGER PRIMARY KEY AUTOINCREMENT,
    run_id       TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
    task_id      TEXT NOT NULL,
    status       TEXT NOT NULL,
    started_at   INTEGER NOT NULL,
    finished_at  INTEGER,
    error        TEXT
  );
  CREATE INDEX task_attempts_by_run ON task_attempts (run_id, id);
  `,
  `
  -- Cron schedules, webhook triggers, task results and stored secrets.
  ALTER TABLE pipelines ADD COLUMN schedule_cron TEXT;
  ALTER TABLE pipelines ADD COLUMN schedule_tz TEXT;
  ALTER TABLE pipelines ADD COLUMN webhook_token TEXT;
  CREATE UNIQUE INDEX pipelines_by_webhook ON pipelines (webhook_token) WHERE webhook_token IS NOT NULL;

  -- JSON: the payload of the webhook call that started the run.
  ALTER TABLE runs ADD COLUMN trigger_data TEXT;
  -- What the task returned, for later tasks to use.
  ALTER TABLE task_runs ADD COLUMN result TEXT;

  -- Values are encrypted before they get here (see secrets.ts).
  CREATE TABLE secrets (
    name        TEXT PRIMARY KEY,
    value       TEXT NOT NULL,
    updated_at  INTEGER NOT NULL
  );
  `,
];

/** How a schedule repeats, without its next run time. */
export type ScheduleRule = Pick<Schedule, 'everySeconds' | 'cron' | 'timeZone'>;

type Row = Record<string, any>;

const newId = () => randomBytes(6).toString('base64url');

export interface RunFilter {
  status?: RunStatus;
  pipelineId?: string;
  limit: number;
  offset: number;
}

export class Store {
  private db: Database;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    try {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
      this.migrate();
    } catch (err) {
      // Do not keep the file open (and, on Windows, locked) when it cannot be used.
      this.statements.clear();
      this.db.close();
      throw err;
    }
  }

  private migrate(): void {
    const applied = Number(this.get('PRAGMA user_version')!.user_version);
    if (applied > MIGRATIONS.length) {
      throw new Error('This data was written by a newer version of Pipeline Runner. Update the app, or start it with another data folder (DATA_DIR).');
    }
    MIGRATIONS.slice(applied).forEach((sql, i) => {
      this.transaction(() => {
        this.db.exec(sql);
        this.db.exec(`PRAGMA user_version = ${applied + i + 1}`);
      });
    });
  }

  close(): void {
    this.statements.clear();
    this.db.close();
  }

  private statements = new Map<string, StatementSync>();

  /** Compiles each distinct statement once; the same few run thousands of times. */
  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  private all(sql: string, ...params: SQLInputValue[]): Row[] {
    return this.prepare(sql).all(...params) as Row[];
  }

  private get(sql: string, ...params: SQLInputValue[]): Row | undefined {
    return this.prepare(sql).get(...params) as Row | undefined;
  }

  /** Runs a statement and reports whether it changed any row. */
  private run(sql: string, ...params: SQLInputValue[]): boolean {
    return Number(this.prepare(sql).run(...params).changes) > 0;
  }

  private depth = 0;

  /** All-or-nothing: either every write in `fn` lands, or none does. Nestable. */
  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    this.db.exec('BEGIN IMMEDIATE');
    this.depth++;
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // SQLite had already rolled back by itself (disk full, I/O error).
        // The error that matters is the one that caused it.
      }
      throw err;
    } finally {
      this.depth--;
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
    const pipeline: Pipeline = { id: newId(), name, tasks, createdAt: now, schedule: null, webhookToken: null };
    this.run(
      'INSERT INTO pipelines (id, name, tasks, created_at) VALUES (?, ?, ?, ?)',
      pipeline.id,
      name,
      JSON.stringify(tasks),
      now,
    );
    return pipeline;
  }

  /** Replaces the definition. Existing runs keep the graph they started with. */
  updatePipeline(id: string, name: string, tasks: TaskDefinition[]): Pipeline | null {
    this.run('UPDATE pipelines SET name = ?, tasks = ? WHERE id = ?', name, JSON.stringify(tasks), id);
    return this.getPipeline(id);
  }

  /** `rule = null` turns the schedule off. */
  setSchedule(id: string, rule: ScheduleRule | null, nextRunAt: number | null): Pipeline | null {
    this.run(
      'UPDATE pipelines SET schedule_every_s = ?, schedule_cron = ?, schedule_tz = ?, next_run_at = ? WHERE id = ?',
      rule?.everySeconds ?? null,
      rule?.cron ?? null,
      rule?.timeZone ?? null,
      rule ? nextRunAt : null,
      id,
    );
    return this.getPipeline(id);
  }

  /** Scheduled pipelines whose next run time has passed. */
  duePipelines(now: number): Pipeline[] {
    return this.all('SELECT * FROM pipelines WHERE next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at', now).map(
      toPipeline,
    );
  }

  /** `token = null` turns the webhook off. */
  setWebhookToken(id: string, token: string | null): Pipeline | null {
    this.run('UPDATE pipelines SET webhook_token = ? WHERE id = ?', token, id);
    return this.getPipeline(id);
  }

  getPipelineByWebhookToken(token: string): Pipeline | null {
    const row = this.get('SELECT * FROM pipelines WHERE webhook_token = ?', token);
    return row ? toPipeline(row) : null;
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
      const recentRuns = this.all('SELECT id, number, status FROM runs WHERE pipeline_id = ? ORDER BY number DESC LIMIT 14', pipeline.id)
        .map((r) => ({ id: r.id as string, number: Number(r.number), status: r.status as RunStatus }))
        .reverse();
      return { ...pipeline, runCount: Number(count?.n ?? 0), latestRun: runs[0] ?? null, recentRuns };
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

  /** `triggerBody` is the webhook payload; leave it undefined for other runs. */
  createRun(pipeline: Pipeline, now: number, trigger: RunTrigger = 'manual', triggerBody?: unknown): RunDetail {
    const id = newId();
    this.transaction(() => {
      const next = this.get('SELECT COALESCE(MAX(number), 0) + 1 AS n FROM runs WHERE pipeline_id = ?', pipeline.id);
      this.run(
        "INSERT INTO runs (id, pipeline_id, number, status, created_at, triggered_by, trigger_data) VALUES (?, ?, ?, 'queued', ?, ?, ?)",
        id,
        pipeline.id,
        Number(next!.n),
        now,
        trigger,
        triggerBody === undefined ? null : JSON.stringify(triggerBody),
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
      trigger: row.triggered_by,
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

    const attempts = new Map<string, TaskAttempt[]>();
    for (const a of this.all('SELECT * FROM task_attempts WHERE run_id = ? ORDER BY id', id)) {
      const list = attempts.get(a.task_id) ?? [];
      list.push({
        number: list.length + 1,
        status: a.status,
        startedAt: Number(a.started_at),
        finishedAt: nullableNumber(a.finished_at),
        error: a.error ?? null,
      });
      attempts.set(a.task_id, list);
    }
    const tasks = this.all('SELECT * FROM task_runs WHERE run_id = ? ORDER BY position', id).map((t) =>
      toTaskRun(t, attempts.get(t.task_id) ?? []),
    );
    const detail: RunDetail = { ...this.toSummary(row), tasks };
    if (row.trigger_data !== null && row.trigger_data !== undefined) detail.triggerBody = JSON.parse(row.trigger_data);
    return detail;
  }

  listRuns(pipelineId: string, limit = 50): RunSummary[] {
    return this.all(`${Store.RUN_SELECT} WHERE runs.pipeline_id = ? ORDER BY runs.number DESC LIMIT ?`, pipelineId, limit).map(
      (row) => this.toSummary(row),
    );
  }

  /** Runs across all pipelines, newest first. */
  searchRuns(filter: RunFilter): RunPage {
    const where: string[] = [];
    const params: SQLInputValue[] = [];
    if (filter.status) {
      where.push('runs.status = ?');
      params.push(filter.status);
    }
    if (filter.pipelineId) {
      where.push('runs.pipeline_id = ?');
      params.push(filter.pipelineId);
    }
    const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
    const total = Number(this.get(`SELECT COUNT(*) AS n FROM runs ${clause}`, ...params)!.n);
    const runs = this.all(
      `${Store.RUN_SELECT} ${clause} ORDER BY runs.created_at DESC, runs.rowid DESC LIMIT ? OFFSET ?`,
      ...params,
      filter.limit,
      filter.offset,
    ).map((row) => this.toSummary(row));
    return { runs, total };
  }

  /** Queued and running runs, oldest first: this ordering is the queue. */
  activeRunIds(): string[] {
    return this.all("SELECT id FROM runs WHERE status IN ('queued', 'running') ORDER BY created_at, rowid").map(
      (r) => r.id as string,
    );
  }

  markRunRunning(runId: string, now: number): boolean {
    return this.run(
      "UPDATE runs SET status = 'running', started_at = COALESCE(started_at, ?) WHERE id = ? AND status = 'queued'",
      now,
      runId,
    );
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

  /**
   * Puts a failed or cancelled run back in the queue. Tasks that succeeded
   * keep their result; everything else starts over with a fresh retry budget.
   */
  requeueUnfinishedTasks(runId: string): boolean {
    return this.transaction(() => {
      const applied = this.run(
        `UPDATE runs SET status = 'queued', cancel_requested = 0, finished_at = NULL
         WHERE id = ? AND status IN ('failed', 'cancelled')`,
        runId,
      );
      if (applied) {
        this.run(
          `UPDATE task_runs
           SET status = 'pending', attempts = 0, started_at = NULL, finished_at = NULL, error = NULL, output = NULL, result = NULL
           WHERE run_id = ? AND status IN ('failed', 'skipped', 'cancelled')`,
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
    result: { error?: string | null; output?: string | null; result?: string | null },
    now: number,
  ): boolean {
    return this.run(
      `UPDATE task_runs SET status = ?, finished_at = ?, error = ?, output = ?, result = ?
       WHERE run_id = ? AND task_id = ? AND status = 'running'`,
      status,
      now,
      result.error ?? null,
      result.output ?? null,
      result.result ?? null,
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

  // ---- secrets (values arrive already encrypted) -------------------------

  listSecrets(): Array<Omit<SecretInfo, 'readable'>> {
    return this.all('SELECT name, updated_at FROM secrets ORDER BY name').map((row) => ({
      name: row.name,
      updatedAt: Number(row.updated_at),
    }));
  }

  getSecret(name: string): string | null {
    return this.get('SELECT value FROM secrets WHERE name = ?', name)?.value ?? null;
  }

  putSecret(name: string, encrypted: string, now: number): void {
    this.run(
      'INSERT INTO secrets (name, value, updated_at) VALUES (?, ?, ?) ON CONFLICT (name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at',
      name,
      encrypted,
      now,
    );
  }

  deleteSecret(name: string): boolean {
    return this.run('DELETE FROM secrets WHERE name = ?', name);
  }

  // ---- attempt log ------------------------------------------------------

  beginAttempt(runId: string, taskId: string, now: number): number {
    const result = this.prepare("INSERT INTO task_attempts (run_id, task_id, status, started_at) VALUES (?, ?, 'running', ?)").run(
      runId,
      taskId,
      now,
    );
    return Number(result.lastInsertRowid);
  }

  endAttempt(attemptId: number, status: 'succeeded' | 'failed' | 'cancelled', error: string | null, now: number): void {
    this.run(
      "UPDATE task_attempts SET status = ?, finished_at = ?, error = ? WHERE id = ? AND status = 'running'",
      status,
      now,
      error,
      attemptId,
    );
  }

  /**
   * After a restart nothing is actually executing, so any task still marked
   * "running" was cut off mid-attempt. Put those back in the queue; the
   * interrupted attempt does not count against the retry budget.
   */
  requeueInterruptedTasks(now: number): number {
    return this.transaction(() => {
      this.run(
        `UPDATE task_attempts SET status = 'interrupted', finished_at = ?, error = 'Interrupted by a server restart.'
         WHERE status = 'running'`,
        now,
      );
      // A run the user cancelled must not start working again.
      this.run(
        `UPDATE task_runs SET status = 'cancelled', finished_at = ?, error = 'Cancelled while running.'
         WHERE status IN ('running', 'pending')
           AND run_id IN (SELECT id FROM runs WHERE cancel_requested = 1 AND status IN ('queued', 'running'))`,
        now,
      );
      const result = this.prepare(
        `UPDATE task_runs
         SET status = 'pending', attempts = MAX(attempts - 1, 0),
             error = 'Interrupted by a server restart; re-queued.'
         WHERE status = 'running'`,
      ).run();
      return Number(result.changes);
    });
  }
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function toPipeline(row: Row): Pipeline {
  return {
    id: row.id,
    name: row.name,
    tasks: JSON.parse(row.tasks),
    createdAt: Number(row.created_at),
    schedule:
      row.next_run_at === null || row.next_run_at === undefined
        ? null
        : {
            everySeconds: nullableNumber(row.schedule_every_s),
            cron: row.schedule_cron ?? null,
            timeZone: row.schedule_tz ?? null,
            nextRunAt: Number(row.next_run_at),
          },
    webhookToken: row.webhook_token ?? null,
  };
}

function toTaskRun(row: Row, attemptLog: TaskAttempt[]): TaskRun {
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
    result: row.result ?? null,
    attemptLog,
  };
}
