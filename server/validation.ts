// Checks a pipeline definition coming in over the API: first its shape, then
// the graph it describes. Nothing reaches the store unless both pass.

import { z } from 'zod';
import { validateGraph } from '../shared/dag.ts';
import type { TaskDefinition } from '../shared/types.ts';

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

const taskSchema = z.discriminatedUnion('type', [
  z.object({
    ...common,
    type: z.literal('simulate'),
    config: z
      .object({
        durationMs: z.number().int().min(0).max(600_000).default(1000),
        failureRate: z.number().min(0).max(1).default(0),
      })
      .default({ durationMs: 1000, failureRate: 0 }),
  }),
  z.object({
    ...common,
    type: z.literal('http'),
    config: z.object({
      url: z.url({ protocol: /^https?$/, error: 'Must be an http(s) URL.' }),
      method: z.enum(['GET', 'POST']).default('GET'),
    }),
  }),
]);

const pipelineSchema = z.object({
  name: z.string().trim().min(1, 'Pipeline name is required.').max(120, 'Pipeline name is too long.'),
  tasks: z.array(taskSchema).min(1, 'A pipeline needs at least one task.').max(200, 'At most 200 tasks per pipeline.'),
});

export type ValidationResult =
  | { ok: true; name: string; tasks: TaskDefinition[] }
  | { ok: false; errors: string[] };

export function validatePipelineInput(input: unknown): ValidationResult {
  const parsed = pipelineSchema.safeParse(input);
  if (!parsed.success) {
    const errors = parsed.error.issues.map((issue) => {
      const where = issue.path.join('.');
      return where ? `${where}: ${issue.message}` : issue.message;
    });
    return { ok: false, errors };
  }
  const graphErrors = validateGraph(parsed.data.tasks);
  if (graphErrors.length > 0) return { ok: false, errors: graphErrors };
  return { ok: true, name: parsed.data.name, tasks: parsed.data.tasks };
}
