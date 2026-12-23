// HTTP API and the server-sent-events stream that keeps browsers current.

import { randomBytes } from 'node:crypto';
import express, { type NextFunction, type Request, type Response } from 'express';
import { isSecretName } from '../shared/expressions.ts';
import type { ApiError, PipelineDetail, RunStatus, ServerEvent } from '../shared/types.ts';
import type { Engine } from './engine.ts';
import type { Scheduler } from './scheduler.ts';
import type { Secrets } from './secrets.ts';
import type { Store } from './store.ts';
import { validatePipelineInput, validateScheduleInput } from './validation.ts';

/** Fans events out to every connected browser. */
export class EventHub {
  private clients = new Set<Response>();

  constructor(heartbeatMs = 25_000) {
    // Comment lines keep idle connections from being closed by proxies.
    setInterval(() => this.write(': ping\n\n'), heartbeatMs).unref();
  }

  attach(_req: Request, res: Response): void {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    this.clients.add(res);
    res.on('close', () => this.clients.delete(res));
  }

  send(event: ServerEvent): void {
    this.write(`data: ${JSON.stringify(event)}\n\n`);
  }

  closeAll(): void {
    for (const res of this.clients) res.end();
    this.clients.clear();
  }

  private write(chunk: string): void {
    for (const res of this.clients) {
      // A browser that has stopped reading would have every later event held
      // in memory for it. Drop it instead: when it reconnects it loads the
      // current state again, which is all the missed events would have told it.
      if (res.writableLength > MAX_UNSENT_BYTES) {
        this.clients.delete(res);
        res.destroy();
      } else {
        res.write(chunk);
      }
    }
  }
}

/** How much one browser may leave unread before its event stream is closed. */
const MAX_UNSENT_BYTES = 8 * 1024 * 1024;

export interface AppOptions {
  /**
   * Host names the API answers to (as in the address bar, without the port).
   * Leave out to answer to any name, which is only right when the server was
   * deliberately opened to a network.
   */
  allowedHosts?: string[];
}

const READ_ONLY_METHODS = ['GET', 'HEAD', 'OPTIONS'];

/** The name part of a Host header: "localhost" for "localhost:3000". Empty if it is not a valid one. */
function hostName(host: string | undefined): string {
  try {
    return host ? new URL(`http://${host}`).hostname.toLowerCase() : '';
  } catch {
    return '';
  }
}

/** Whether a browser's Origin header names the address this request was sent to. */
function isSameOrigin(origin: string, host: string | undefined): boolean {
  try {
    return !!host && new URL(origin).host.toLowerCase() === host.toLowerCase();
  } catch {
    // "null" (a sandboxed page or a local file) and anything unreadable.
    return false;
  }
}

const RUN_STATUSES: RunStatus[] = ['queued', 'running', 'succeeded', 'failed', 'cancelled'];

/** Largest webhook payload kept with a run. */
const WEBHOOK_BODY_LIMIT = 64 * 1024;
const WEBHOOK_TOO_LARGE = `The payload is too large (${WEBHOOK_BODY_LIMIT / 1024} KB at most).`;
/** Largest JSON body read at all, for any endpoint. */
const JSON_BODY_LIMIT = '1mb';
const SERVER_TIME_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';

export function createApp(store: Store, engine: Engine, hub: EventHub, scheduler: Scheduler, secrets: Secrets, options: AppOptions = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    // No other site may show this app inside a frame and trick clicks out of it.
    res.setHeader('Content-Security-Policy', "frame-ancestors 'none'");
    res.setHeader('Referrer-Policy', 'no-referrer');
    next();
  });
  app.use(express.json({ limit: JSON_BODY_LIMIT }));

  const fail = (res: Response, status: number, error: string, details?: string[]) => {
    const body: ApiError = { error, details };
    res.status(status).json(body);
  };

  engine.onRunChanged((run, previousStatus) => hub.send({ type: 'run', run, previousStatus }));

  const api = express.Router();

  // The API has no login, so the browser is what keeps other websites out of
  // it, and two requests get past the browser's own rules:
  // - a site whose name is re-pointed at this machine ("DNS rebinding") looks
  //   like the same site to the browser, but still sends its own name as Host;
  // - a plain form post from another site needs no permission, but says where
  //   it came from in Origin.
  // Webhooks are exempt: they are meant to be called from elsewhere, and the
  // token in their address is what protects them.
  api.use((req, res, next) => {
    if (req.path.startsWith('/hooks/')) return next();
    if (options.allowedHosts && !options.allowedHosts.includes(hostName(req.headers.host))) {
      return fail(
        res,
        403,
        `This server does not answer to "${req.headers.host ?? ''}". Open it as localhost, or list the name in ALLOWED_HOSTS when starting it.`,
      );
    }
    const origin = req.headers.origin;
    if (origin && !READ_ONLY_METHODS.includes(req.method) && !isSameOrigin(origin, req.headers.host)) {
      return fail(res, 403, 'Requests from other websites are not accepted.');
    }
    next();
  });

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

  api.put('/pipelines/:id', (req, res) => {
    if (!store.getPipeline(req.params.id)) return fail(res, 404, 'Pipeline not found.');
    const result = validatePipelineInput(req.body);
    if (!result.ok) return fail(res, 400, 'The pipeline definition is not valid.', result.errors);
    // Runs already queued or finished keep the graph they were created with.
    const pipeline = store.updatePipeline(req.params.id, result.name, result.tasks)!;
    hub.send({ type: 'pipeline.updated', pipeline });
    res.json(pipeline);
  });

  api.put('/pipelines/:id/schedule', (req, res) => {
    if (!store.getPipeline(req.params.id)) return fail(res, 404, 'Pipeline not found.');
    const result = validateScheduleInput(req.body, SERVER_TIME_ZONE);
    if (!result.ok) return fail(res, 400, 'The schedule is not valid.', result.errors);
    res.json(scheduler.setSchedule(req.params.id, result.rule));
  });

  // Turns the pipeline's webhook on or off. The token is the only thing that
  // protects the trigger URL, so it can be replaced if it leaks.
  api.put('/pipelines/:id/webhook', (req, res) => {
    const current = store.getPipeline(req.params.id);
    if (!current) return fail(res, 404, 'Pipeline not found.');
    const { enabled, regenerate, ...unknown } = req.body ?? {};
    if (typeof enabled !== 'boolean' || (regenerate !== undefined && typeof regenerate !== 'boolean') || Object.keys(unknown).length > 0) {
      return fail(res, 400, 'Send { "enabled": true or false } and optionally "regenerate": true for a new URL.');
    }
    const token = !enabled ? null : current.webhookToken && !regenerate ? current.webhookToken : randomBytes(24).toString('base64url');
    const pipeline = store.setWebhookToken(current.id, token)!;
    hub.send({ type: 'pipeline.updated', pipeline });
    res.json(pipeline);
  });

  // The webhook itself: whoever has the URL can start a run. A JSON body is
  // kept with the run and is available to tasks as {{trigger.body}}.
  api.post('/hooks/:token', (req, res) => {
    const pipeline = store.getPipelineByWebhookToken(req.params.token);
    if (!pipeline) return fail(res, 404, 'Unknown webhook URL.');
    const body = req.body === undefined ? null : req.body;
    // Bytes, not characters: "€" is one character but three bytes.
    if (Buffer.byteLength(JSON.stringify(body)) > WEBHOOK_BODY_LIMIT) return fail(res, 413, WEBHOOK_TOO_LARGE);
    const run = engine.enqueue(pipeline.id, 'webhook', body)!;
    res.status(202).json({ runId: run.id, number: run.number, pipelineId: pipeline.id });
  });

  // Secrets: names can be listed, values can only be written.
  api.get('/secrets', (_req, res) => {
    res.json(secrets.list());
  });

  api.put('/secrets/:name', (req, res) => {
    const { name } = req.params;
    if (!isSecretName(name)) {
      return fail(res, 400, 'A secret name starts with a letter or "_" and contains only letters, digits and "_" (64 characters at most).');
    }
    const { value, ...unknown } = req.body ?? {};
    if (typeof value !== 'string' || value.length === 0 || value.length > 8192 || Object.keys(unknown).length > 0) {
      return fail(res, 400, 'Send { "value": "..." } with 1 to 8192 characters.');
    }
    secrets.set(name, value);
    res.status(204).end();
  });

  api.delete('/secrets/:name', (req, res) => {
    if (!secrets.delete(req.params.name)) return fail(res, 404, 'Secret not found.');
    res.status(204).end();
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

  api.get('/runs', (req, res) => {
    const { status, pipelineId } = req.query;
    if (status !== undefined && !RUN_STATUSES.includes(status as RunStatus)) {
      return fail(res, 400, `status must be one of: ${RUN_STATUSES.join(', ')}.`);
    }
    const clamp = (value: unknown, fallback: number, max: number) => {
      const n = Number(value ?? fallback);
      return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
    };
    res.json(
      store.searchRuns({
        status: status as RunStatus | undefined,
        pipelineId: typeof pipelineId === 'string' && pipelineId ? pipelineId : undefined,
        limit: Math.max(1, clamp(req.query.limit, 25, 100)),
        offset: clamp(req.query.offset, 0, Number.MAX_SAFE_INTEGER),
      }),
    );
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

  api.post('/runs/:id/retry', (req, res) => {
    const run = store.getRun(req.params.id);
    if (!run) return fail(res, 404, 'Run not found.');
    if (!engine.retryFailed(run.id)) return fail(res, 409, 'Only a failed or cancelled run can be retried.');
    res.json(store.getRun(run.id));
  });

  api.use((_req, res) => fail(res, 404, 'Unknown API endpoint.'));

  app.use('/api', api);

  app.use('/api', (err: any, req: Request, res: Response, next: NextFunction) => {
    // Too late to change the status; all that is left is to close the connection.
    if (res.headersSent) return next(err);
    if (err?.type === 'entity.parse.failed') return fail(res, 400, 'The request body is not valid JSON.');
    if (err?.type === 'entity.too.large') {
      // The body was refused before any route saw it, so answer a webhook
      // caller with the limit that applies to webhooks.
      return fail(res, 413, req.path.startsWith('/hooks/') ? WEBHOOK_TOO_LARGE : 'The request body is too large (1 MB at most).');
    }
    // Express and its body parser mark what the client got wrong with a 4xx
    // status (a path that is not valid percent-encoding, an unsupported
    // encoding, a dropped upload). Those are not server faults: answer with
    // the status and a plain reason, and keep the stack out of the log.
    const status = err?.status ?? err?.statusCode;
    if (Number.isInteger(status) && status >= 400 && status < 500) {
      return fail(res, status, err instanceof URIError ? 'The address of this request is not valid.' : 'The request could not be read.');
    }
    console.error(err);
    fail(res, 500, 'Internal server error.');
  });

  return app;
}
