// Types shared by the server and the web client.

export type TaskType = 'simulate' | 'http';

export interface SimulateConfig {
  /** How long the simulated work takes. */
  durationMs: number;
  /** Probability (0..1) that an attempt fails. 1 = always fails. */
  failureRate: number;
}

export interface HttpConfig {
  url: string;
  method: 'GET' | 'POST';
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

export interface Pipeline {
  id: string;
  name: string;
  tasks: TaskDefinition[];
  createdAt: number;
}

export type RunStatus = 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
export type TaskStatus = 'pending' | 'running' | 'succeeded' | 'failed' | 'skipped' | 'cancelled';

export const ACTIVE_RUN_STATUSES: RunStatus[] = ['queued', 'running'];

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
  output: string | null;
}

export interface RunSummary {
  id: string;
  pipelineId: string;
  pipelineName: string;
  /** 1-based, per pipeline. */
  number: number;
  status: RunStatus;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  finishedAt: number | null;
  taskCounts: Partial<Record<TaskStatus, number>>;
}

export interface RunDetail extends RunSummary {
  tasks: TaskRun[];
}

export interface PipelineListItem extends Pipeline {
  runCount: number;
  latestRun: RunSummary | null;
}

export interface PipelineDetail extends Pipeline {
  runs: RunSummary[];
}

/** Messages pushed to the browser over the SSE stream. */
export type ServerEvent =
  | { type: 'run'; run: RunDetail }
  | { type: 'pipeline.created'; pipeline: Pipeline }
  | { type: 'pipeline.deleted'; pipelineId: string };

export interface ApiError {
  error: string;
  details?: string[];
}
