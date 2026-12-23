// Types shared by the server and the web client.

export type TaskType = 'simulate' | 'http';

export interface SimulateConfig {
  /** How long the simulated work takes. */
  durationMs: number;
  /** Probability (0..1) that an attempt fails. 1 = always fails. */
  failureRate: number;
}

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/** The url, header values and body may contain {{expressions}}. */
export interface HttpConfig {
  url: string;
  method: HttpMethod;
  headers: Record<string, string>;
  /** Sent as the request body; null for none. */
  body: string | null;
  /** Status codes that count as success. Empty means any 2xx. */
  expectedStatus: number[];
}

export interface TaskDefinition {
  /** Unique within the pipeline; referenced by `dependsOn`. */
  id: string;
  type: TaskType;
  config: SimulateConfig | HttpConfig;
  dependsOn: string[];
  /** Extra attempts after the first failure. */
  retries: number;
  /** Per-attempt time limit. */
  timeoutMs: number;
}

/** Runs the pipeline automatically: at a fixed interval, or on a cron expression. */
export interface Schedule {
  /** Set for interval schedules, null for cron schedules. */
  everySeconds: number | null;
  /** Set for cron schedules: "minute hour day-of-month month day-of-week". */
  cron: string | null;
  /** IANA time zone the cron expression is read in, e.g. "Europe/Berlin". */
  timeZone: string | null;
  nextRunAt: number;
}

export interface SecretInfo {
  name: string;
  updatedAt: number;
  /** False when the stored value cannot be decrypted with the current key, so tasks using it will fail. */
  readable: boolean;
}

export interface Pipeline {
  id: string;
  name: string;
  tasks: TaskDefinition[];
  createdAt: number;
  schedule: Schedule | null;
  /** When set, POST /api/hooks/<token> starts a run. */
  webhookToken: string | null;
}

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export const ACTIVE_RUN_STATUSES: RunStatus[] = ['queued', 'running'];

export type AttemptStatus = 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';

/** One execution attempt of a task. Kept even when the task is retried. */
export interface TaskAttempt {
  number: number;
  status: AttemptStatus;
  startedAt: number;
  finishedAt: number | null;
  error: string | null;
}

export type RunTrigger = 'manual' | 'schedule' | 'webhook';

export interface TaskRun {
  taskId: string;
  type: TaskType;
  config: SimulateConfig | HttpConfig;
  dependsOn: string[];
  status: TaskStatus;
  attempts: number;
  maxAttempts: number;
  timeoutMs: number;
  startedAt: number | null;
  finishedAt: number | null;
  /** Why the task failed, was skipped, or was cancelled. Also set while retrying. */
  error: string | null;
  /** One-line summary of what happened. */
  output: string | null;
  /** What the task returned (an HTTP response body), usable as {{tasks.<id>.output}}. */
  result: string | null;
  /** Every attempt ever made, oldest first, including ones before a "retry failed". */
  attemptLog: TaskAttempt[];
}

export interface RunSummary {
  id: string;
  pipelineId: string;
  pipelineName: string;
  /** 1-based, per pipeline. */
  number: number;
  status: RunStatus;
  trigger: RunTrigger;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  taskCounts: Partial<Record<TaskStatus, number>>;
}

export interface RunDetail extends RunSummary {
  /** JSON payload of the webhook call that started the run; undefined otherwise. */
  triggerBody?: unknown;
  tasks: TaskRun[];
}

export interface PipelineListItem extends Pipeline {
  runCount: number;
  latestRun: RunSummary | null;
  /** The last few runs, oldest first, for the at-a-glance history strip. */
  recentRuns: Array<Pick<RunSummary, 'id' | 'number' | 'status'>>;
}

export interface PipelineDetail extends Pipeline {
  runs: RunSummary[];
}

export interface RunPage {
  runs: RunSummary[];
  /** Number of runs matching the filters, across all pages. */
  total: number;
}

/** Messages pushed to the browser over the SSE stream. */
export type ServerEvent =
  /**
   * `previousStatus` is the status the run had before this change: null for a
   * run that was just created, the same as `run.status` when something else
   * about the run changed. A filtered list needs it to tell a run that just
   * started matching from one that matched all along.
   */
  | { type: 'run'; run: RunDetail; previousStatus: RunStatus | null }
  | { type: 'pipeline.created'; pipeline: Pipeline }
  | { type: 'pipeline.updated'; pipeline: Pipeline }
  | { type: 'pipeline.deleted'; pipelineId: string };

export interface ApiError {
  error: string;
  details?: string[];
}
