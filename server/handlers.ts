// What a task actually does. The engine only knows this interface, so adding
// a task type means adding one entry to `defaultHandlers` (plus its config
// schema in validation.ts).

import type { HttpConfig, SimulateConfig, TaskType } from '../shared/types.ts';

export interface TaskContext {
  /** Aborted when the run is cancelled or the attempt times out. */
  signal: AbortSignal;
  /** 1-based attempt number. */
  attempt: number;
}

/** Resolves with a short human-readable result, or throws to fail the attempt. */
export type TaskHandler = (config: any, ctx: TaskContext) => Promise<string | void>;

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** Stands in for real work: waits, then fails with the configured probability. */
const simulate: TaskHandler = async (config: SimulateConfig, { signal }) => {
  await sleep(config.durationMs, signal);
  if (Math.random() < config.failureRate) {
    throw new Error(`Simulated failure (configured failure rate: ${Math.round(config.failureRate * 100)}%).`);
  }
  return `Simulated ${config.durationMs} ms of work.`;
};

/** Calls a URL and fails on a network error or a non-2xx response. */
const http: TaskHandler = async (config: HttpConfig, { signal }) => {
  const response = await fetch(config.url, { method: config.method, signal });
  const body = await response.text();
  if (!response.ok) {
    throw new Error(`${config.method} ${config.url} responded ${response.status} ${response.statusText}`.trim());
  }
  return `${response.status} ${response.statusText}, ${body.length} bytes`.trim();
};

export const defaultHandlers: Record<TaskType, TaskHandler> = { simulate, http };
