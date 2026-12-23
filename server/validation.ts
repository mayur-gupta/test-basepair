// Checks what comes in over the API: first its shape, then (for pipelines) the
// graph it describes and the expressions it uses. Nothing reaches the store
// unless all pass. Unknown fields are rejected rather than silently dropped,
// so a typo or an unsupported option is reported, not ignored.

import { z } from 'zod';
import { isValidTimeZone, nextCronTime, parseCron } from '../shared/cron.ts';
import { validateGraph } from '../shared/dag.ts';
import { isHttpUrlTemplate, validateExpressions } from '../shared/expressions.ts';
import type { TaskDefinition } from '../shared/types.ts';
import type { ScheduleRule } from './store.ts';

const common = {
  id: z
    .string()
    .trim()
    .min(1, 'Task id is required.')
    .max(64, 'Task id is too long (64 characters at most).')
    .regex(/^[A-Za-z0-9_.-]+$/, 'Task ids may only contain letters, digits, ".", "_" and "-".'),
  dependsOn: z.array(z.string()).default([]),
  retries: z.number().int().min(0).max(10).default(0),
  timeoutMs: z.number().int().min(100).max(600_000).default(30_000),
};

/** An http(s) address, which may contain {{expressions}}. */
const urlTemplate = z
  // A task with no "url" at all gets the same message as an empty one.
  .string({ error: (issue) => (issue.input === undefined ? 'A URL is required.' : undefined) })
  .trim()
  .min(1, 'A URL is required.')
  .max(2000, 'The URL is too long.')
  // An empty URL has already been reported as missing; one message is enough.
  .refine((url) => url === '' || isHttpUrlTemplate(url), 'Must be an http(s) URL.');

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/;

const httpConfig = z
  .strictObject({
    url: urlTemplate,
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).default('GET'),
    headers: z
      .record(
        z.string(),
        z
          .string()
          .max(4000, 'A header value is too long.')
          .regex(/^[^\r\n\0]*$/, 'A header value is a single line.'),
      )
      .default({})
      .refine((headers) => Object.keys(headers).length <= 50, 'At most 50 headers.')
      .refine((headers) => Object.keys(headers).every((name) => HEADER_NAME.test(name)), 'Header names may not contain spaces or colons.'),
    body: z.string().max(100_000, 'The body is too long (100,000 characters at most).').nullable().default(null),
    expectedStatus: z.array(z.number().int().min(100).max(599)).max(20).default([]),
  })
  .refine((config) => config.method !== 'GET' || !config.body, 'A GET request cannot have a body.');

const taskSchema = z.discriminatedUnion('type', [
  z.strictObject({
    ...common,
    type: z.literal('simulate'),
    config: z
      .strictObject({
        durationMs: z.number().int().min(0).max(600_000).default(1000),
        failureRate: z.number().min(0).max(1).default(0),
      })
      .default({ durationMs: 1000, failureRate: 0 }),
  }),
  z.strictObject({ ...common, type: z.literal('http'), config: httpConfig }),
]);

const pipelineSchema = z.strictObject({
  name: z.string().trim().min(1, 'Pipeline name is required.').max(120, 'Pipeline name is too long.'),
  tasks: z.array(taskSchema).min(1, 'A pipeline needs at least one task.').max(200, 'At most 200 tasks per pipeline.'),
});

function messages(error: z.ZodError): string[] {
  return error.issues.map((issue) => {
    const where = issue.path.join('.');
    return where ? `${where}: ${issue.message}` : issue.message;
  });
}

export type ValidationResult =
  | { ok: true; name: string; tasks: TaskDefinition[] }
  | { ok: false; errors: string[] };

export function validatePipelineInput(input: unknown): ValidationResult {
  const parsed = pipelineSchema.safeParse(input);
  if (!parsed.success) return { ok: false, errors: messages(parsed.error) };
  const tasks: TaskDefinition[] = parsed.data.tasks;
  const graphErrors = validateGraph(tasks);
  if (graphErrors.length > 0) return { ok: false, errors: graphErrors };
  const expressionErrors = validateExpressions(tasks);
  if (expressionErrors.length > 0) return { ok: false, errors: expressionErrors };
  return { ok: true, name: parsed.data.name, tasks };
}

const scheduleSchema = z.union([
  z.strictObject({ everySeconds: z.null() }),
  z.strictObject({
    everySeconds: z
      .number()
      .int('everySeconds must be a whole number.')
      .min(10, 'The shortest interval is 10 seconds.')
      .max(7 * 86_400, 'The longest interval is 7 days.'),
  }),
  z.strictObject({ cron: z.string().trim().max(200), timeZone: z.string().trim().max(64).optional() }),
]);

export type ScheduleResult = { ok: true; rule: ScheduleRule | null } | { ok: false; errors: string[] };

/** `{ everySeconds: n }`, `{ cron, timeZone? }`, or `{ everySeconds: null }` for off. */
export function validateScheduleInput(input: unknown, defaultTimeZone: string): ScheduleResult {
  const parsed = scheduleSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: [
        'Send { "everySeconds": 10 to 604800 }, { "cron": "0 2 * * *", "timeZone": "Europe/Berlin" }, or { "everySeconds": null } to turn the schedule off.',
      ],
    };
  }
  const data = parsed.data;
  if ('cron' in data) {
    const timeZone = data.timeZone || defaultTimeZone;
    if (!isValidTimeZone(timeZone)) return { ok: false, errors: [`"${timeZone}" is not a known time zone. Use a name like "Europe/Berlin" or "UTC".`] };
    try {
      parseCron(data.cron);
    } catch (err) {
      return { ok: false, errors: [(err as Error).message] };
    }
    if (nextCronTime(data.cron, timeZone, Date.now()) === null) {
      return { ok: false, errors: ['This expression never matches a real date, so the pipeline would never run.'] };
    }
    return { ok: true, rule: { everySeconds: null, cron: data.cron.split(/\s+/).join(' '), timeZone } };
  }
  return { ok: true, rule: data.everySeconds === null ? null : { everySeconds: data.everySeconds, cron: null, timeZone: null } };
}
