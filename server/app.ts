// HTTP API and the server-sent-events stream that keeps browsers current.

import express, { type NextFunction, type Request, type Response } from 'express';
import type { ApiError, PipelineDetail, ServerEvent } from '../shared/types.ts';
import type { Engine } from './engine.ts';
import type { Store } from './store.ts';
import { validatePipelineInput } from './validation.ts';

/** Fans events out to every connected browser. */
export class EventHub {
  private clients = new Set<Response>();

  constructor(heartbeatMs = 25_000) {
    // Comment lines keep idle connections from being closed by proxies.
    setInterval(() => this.write(': ping\n\n'), heartbeatMs).unref();
  }

  attach(req: Request, res: Response): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    this.clients.add(res);
    req.on('close', () => this.clients.delete(res));
  }

  send(event: ServerEvent): void {
    this.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  closeAll(): void {
    for (const res of this.clients) res.end();
    this.clients.clear();
  }

  private write(chunk: string): void {
    for (const res of this.clients) res.write(chunk);
  }
}

export function createApp(store: Store, engine: Engine, hub: EventHub) {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  const fail = (res: Response, status: number, error: string, details?: string[]) => {
    const body: ApiError = { error, details };
    res.status(status).json(body);
  };

  engine.onRunChanged((run) => hub.send({ type: 'run', run }));

  const api = express.Router();

  api.get('/events', (req, res) => hub.attach(req, res));

  api.get('/pipelines', (_req, res) => {
    res.json(store.listPipelines());
  });

  api.post('/pipelines', (req, res) => {
    const result = validatePipelineInput(req.body);
    if (!result.ok) return fail(res, 400, 'The pipeline definition is not valid.', result.errors);
    const pipeline = store.createPipeline(result.name, result.tasks, Date.now());
    hub.send({ type: 'pipeline.created', pipeline });
    res.status(201).json(pipeline);
  });

  api.get('/pipelines/:id', (req, res) => {
    const pipeline = store.getPipeline(req.params.id);
    if (!pipeline) return fail(res, 404, 'Pipeline not found.');
    const detail: PipelineDetail = { ...pipeline, runs: store.listRuns(pipeline.id) };
    res.json(detail);
  });

  api.delete('/pipelines/:id', (req, res) => {
    if (!store.getPipeline(req.params.id)) return fail(res, 404, 'Pipeline not found.');
    if (store.hasActiveRuns(req.params.id)) {
      return fail(res, 409, 'This pipeline has a run in progress. Cancel it or wait for it to finish first.');
    }
    store.deletePipeline(req.params.id);
    hub.send({ type: 'pipeline.deleted', pipelineId: req.params.id });
    res.status(204).end();
  });

  api.post('/pipelines/:id/runs', (req, res) => {
    const run = engine.enqueue(req.params.id);
    if (!run) return fail(res, 404, 'Pipeline not found.');
    res.status(201).json(run);
  });

  api.get('/runs/:id', (req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) return fail(res, 404, 'Run not found.');
    res.json(run);
  });

  api.post('/runs/:id/cancel', (req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) return fail(res, 404, 'Run not found.');
    if (!engine.cancel(run.id)) return fail(res, 409, 'This run has already finished or is already being cancelled.');
    res.json(store.getRun(run.id));
  });

  api.use((_req, res) => fail(res, 404, 'Unknown API endpoint.'));

  app.use('/api', api);

  app.use('/api', (err: any, _req: Request, res: Response, _next: NextFunction) => {
    if (err?.type === 'entity.parse.failed') return fail(res, 400, 'The request body is not valid JSON.');
    console.error(err);
    fail(res, 500, 'Internal server error.');
  });

  return app;
}
