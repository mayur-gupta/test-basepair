import type { ApiError, Pipeline, PipelineDetail, PipelineListItem, RunDetail } from '../../shared/types.ts';

/** An API failure with a message fit to show to the user. */
export class RequestError extends Error {
  constructor(
    message: string,
    public status: number,
    public details: string[] = [],
  ) {
    super(message);
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api${path}`, {
      method,
      headers: body === undefined ? undefined : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  } catch {
    throw new RequestError('Could not reach the server. Check that it is still running.', 0);
  }
  if (response.status === 204) return undefined as T;
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const err = data as ApiError | null;
    throw new RequestError(err?.error ?? `Request failed (${response.status}).`, response.status, err?.details);
  }
  return data as T;
}

export const api = {
  listPipelines: () => request<PipelineListItem[]>('GET', '/pipelines'),
  getPipeline: (id: string) => request<PipelineDetail>('GET', `/pipelines/${id}`),
  createPipeline: (input: { name: string; tasks: unknown[] }) => request<Pipeline>('POST', '/pipelines', input),
  deletePipeline: (id: string) => request<void>('DELETE', `/pipelines/${id}`),
  startRun: (pipelineId: string) => request<RunDetail>('POST', `/pipelines/${pipelineId}/runs`),
  getRun: (id: string) => request<RunDetail>('GET', `/runs/${id}`),
  cancelRun: (id: string) => request<RunDetail>('POST', `/runs/${id}/cancel`),
};
