// What a task actually does. The engine only knows this interface, so adding
// a task type means adding one entry to `defaultHandlers` (plus its config
// schema in validation.ts).

import type { HttpConfig, SimulateConfig, TaskType } from '../shared/types.ts';

export interface TaskContext {
  /** Aborted when the run is cancelled or the attempt times out. */
  signal: AbortSignal;
  /** 1-based attempt number. */
  attempt: number;
  /**
   * Blanks out the secrets this task was given. Call it before shortening
   * text that will be reported, and pass `cutOff` for text that was already
   * cut short, so that no part of a secret is left behind.
   */
  redact?: (text: string, cutOff?: boolean) => string;
}

/**
 * Throws to fail the attempt. Otherwise resolves with a one-line summary, or
 * with a summary plus a `result` that later tasks can use in expressions.
 */
export type TaskHandler = (config: any, ctx: TaskContext) => Promise<string | void | { summary: string; result: string }>;

/** How much of a response is kept for later tasks and for display. */
export const RESULT_LIMIT_BYTES = 64 * 1024;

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

/** Reads at most `limit` bytes of the response, then stops downloading. */
async function readCapped(response: Response, limit: number): Promise<{ text: string; bytes: number; truncated: boolean }> {
  if (!response.body) return { text: '', bytes: 0, truncated: false };
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (bytes + value.length > limit) {
      chunks.push(value.subarray(0, limit - bytes));
      bytes = limit;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    bytes += value.length;
  }
  // `stream` leaves out a character that the limit cut in half.
  return { text: new TextDecoder().decode(Buffer.concat(chunks), { stream: truncated }), bytes, truncated };
}

/**
 * Makes an HTTP request. Fails on a network error or an unexpected status
 * (by default anything outside 2xx). The response body becomes the result.
 */
const http: TaskHandler = async (config: HttpConfig, { signal, redact = (text) => text }) => {
  // Expressions are filled in by now, so the address is checked again here.
  if (!/^https?:\/\//i.test(config.url) || !URL.canParse(config.url)) {
    throw new Error(`"${config.url}" is not an http(s) address.`);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(config.headers ?? {})) headers.set(name, value);
  const body = config.method === 'GET' || !config.body ? undefined : config.body;
  if (body !== undefined && !headers.has('content-type')) {
    headers.set('content-type', /^\s*[[{]/.test(body) ? 'application/json' : 'text/plain; charset=utf-8');
  }

  const response = await fetch(config.url, { method: config.method, headers, body, signal });
  const { text: received, bytes, truncated } = await readCapped(response, RESULT_LIMIT_BYTES);
  const text = redact(received, truncated);
  const status = `${response.status} ${response.statusText}`.trim();
  const expected = config.expectedStatus ?? [];
  if (expected.length > 0 ? !expected.includes(response.status) : !response.ok) {
    const wanted = expected.length > 0 ? ` (expected ${expected.join(' or ')})` : '';
    const said = text.trim() ? `: ${text.trim().slice(0, 300)}` : '';
    throw new Error(`${config.method} ${config.url} responded ${status}${wanted}${said}`);
  }
  const size = truncated ? `more than ${RESULT_LIMIT_BYTES / 1024} KB, only the first ${RESULT_LIMIT_BYTES / 1024} KB kept` : `${bytes} bytes`;
  return { summary: `${status}, ${size}`, result: text };
};

export const defaultHandlers: Record<TaskType, TaskHandler> = { simulate, http };
