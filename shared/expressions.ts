// Expressions let a task use values that only exist when a run happens:
//
//   {{tasks.fetch.output}}            what the task "fetch" returned (text)
//   {{tasks.fetch.output.user.id}}    a field of it, when it returned JSON
//   {{trigger.body.orderId}}          a field of the webhook payload that started the run
//   {{secrets.API_KEY}}               a stored secret
//   {{run.id}}  {{run.number}}
//
// Adding "| json" (as in {{tasks.fetch.output.name | json}}) writes the value
// as a JSON literal, quoted and escaped, for use inside a JSON body.

const PATTERN = /\{\{([^{}]*)\}\}/g;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const isSecretName = (name: string) => SECRET_NAME.test(name) && name.length <= 64;

/**
 * Whether the text is an http(s) address once its {{expressions}} are filled
 * in. They are stood in for by "x", so an expression may contain spaces or
 * "|" and may sit anywhere after the scheme. The server and the pipeline form
 * both use this, so the form never refuses what the API accepts.
 */
export function isHttpUrlTemplate(text: string): boolean {
  const filled = text.trim().replace(PATTERN, 'x');
  if (!/^https?:\/\//i.test(filled)) return false;
  try {
    new URL(filled);
    return true;
  } catch {
    return false;
  }
}

export type Reference =
  | { kind: 'task'; taskId: string; path: string[] }
  | { kind: 'trigger'; path: string[] }
  | { kind: 'secret'; name: string }
  | { kind: 'run'; field: 'id' | 'number' };

export interface ParsedExpression {
  /** The text as written, including the braces. */
  raw: string;
  reference: Reference;
  asJson: boolean;
}

export class ExpressionError extends Error {}

/** Every string inside a (possibly nested) config value. */
export function collectStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.flatMap(collectStrings);
  if (value && typeof value === 'object') return Object.values(value).flatMap(collectStrings);
  return [];
}

function parseOne(raw: string, inner: string, taskIds: string[]): ParsedExpression {
  const [target, filter, extra] = inner.split('|').map((part) => part.trim());
  if (extra !== undefined || (filter !== undefined && filter !== 'json')) {
    throw new ExpressionError(`${raw}: the only thing allowed after "|" is "json".`);
  }
  const asJson = filter === 'json';
  const path = (rest: string) => (rest ? rest.split('.') : []);

  if (target.startsWith('secrets.')) {
    const name = target.slice('secrets.'.length);
    if (!isSecretName(name)) throw new ExpressionError(`${raw}: "${name}" is not a valid secret name.`);
    return { raw, reference: { kind: 'secret', name }, asJson };
  }
  if (target === 'run.id' || target === 'run.number') {
    return { raw, reference: { kind: 'run', field: target === 'run.id' ? 'id' : 'number' }, asJson };
  }
  if (target === 'trigger.body' || target.startsWith('trigger.body.')) {
    return { raw, reference: { kind: 'trigger', path: path(target.slice('trigger.body.'.length)) }, asJson };
  }
  if (target.startsWith('tasks.')) {
    // Task ids may contain dots, so match against the known ids, longest first.
    const taskId = [...taskIds]
      .sort((a, b) => b.length - a.length)
      .find((id) => target === `tasks.${id}.output` || target.startsWith(`tasks.${id}.output.`));
    if (!taskId) {
      throw new ExpressionError(`${raw}: write it as {{tasks.<task id>.output}}, using the id of a task in this pipeline.`);
    }
    return { raw, reference: { kind: 'task', taskId, path: path(target.slice(`tasks.${taskId}.output.`.length)) }, asJson };
  }
  throw new ExpressionError(`${raw}: expressions start with "tasks.", "trigger.body", "secrets." or "run.".`);
}

/** Parses every {{...}} in the text. Throws ExpressionError on the first bad one. */
export function parseExpressions(text: string, taskIds: string[]): ParsedExpression[] {
  return [...text.matchAll(PATTERN)].map((match) => parseOne(match[0], match[1], taskIds));
}

interface GraphNode {
  id: string;
  /** The task type, when known. Only "http" tasks produce output. */
  type?: string;
  dependsOn: string[];
  config: unknown;
}

/**
 * Problems with the expressions in a pipeline definition. A task may only use
 * the output of tasks that are guaranteed to have finished before it starts,
 * and only of tasks that produce output at all: catching that here beats a
 * pipeline that saves fine and then fails on every run.
 */
export function validateExpressions(tasks: GraphNode[]): string[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const ids = [...byId.keys()];
  const upstream = (id: string, seen = new Set<string>()): Set<string> => {
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (!seen.has(dep)) upstream(dep, seen.add(dep));
    }
    return seen;
  };

  const problems: string[] = [];
  for (const task of tasks) {
    const before = upstream(task.id);
    for (const text of collectStrings(task.config)) {
      let parsed: ParsedExpression[];
      try {
        parsed = parseExpressions(text, ids);
      } catch (err) {
        problems.push(`Task "${task.id}": ${(err as Error).message}`);
        continue;
      }
      for (const { raw, reference } of parsed) {
        if (reference.kind !== 'task') continue;
        const source = byId.get(reference.taskId);
        if (reference.taskId === task.id) {
          problems.push(`Task "${task.id}": ${raw} refers to the task's own output.`);
        } else if (source?.type !== undefined && source.type !== 'http') {
          problems.push(`Task "${task.id}": ${raw} uses the output of "${reference.taskId}", but only HTTP request tasks produce output and "${reference.taskId}" is not one.`);
        } else if (!before.has(reference.taskId)) {
          problems.push(
            `Task "${task.id}": ${raw} uses the output of "${reference.taskId}", which does not run before it. Add "${reference.taskId}" to the tasks it runs after.`,
          );
        }
      }
    }
  }
  return [...new Set(problems)];
}

/** What expressions can see while a task runs. */
export interface Scope {
  taskIds: string[];
  /** Output of a task that has succeeded; undefined otherwise. */
  taskOutput: (taskId: string) => string | null | undefined;
  /** Payload of the webhook call that started the run; undefined for other runs. */
  triggerBody: unknown;
  /** Returns the secret's value, or null if no secret has that name. */
  secret: (name: string) => string | null;
  run: { id: string; number: number };
}

const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

/**
 * Follows a path into JSON data. Only the data itself is reachable: fields a
 * plain object has of its own, and positions in a list. Looking keys up
 * directly would also find what JavaScript adds to every value ("toString",
 * "constructor", "length"), which is never what was in the response.
 */
function dig(root: unknown, path: string[], raw: string): unknown {
  let value = root;
  for (const key of path) {
    const found = Array.isArray(value)
      ? ARRAY_INDEX.test(key) && Number(key) < value.length
      : isPlainObject(value) && Object.hasOwn(value, key);
    if (!found) throw new ExpressionError(`${raw}: there is nothing at "${key}".`);
    value = (value as Record<string, unknown>)[key];
  }
  return value;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/** The value as JSON text. Fails rather than insert nothing for a value JSON has no way to write. */
function toJson(value: unknown, raw: string): string {
  let json: string | undefined;
  try {
    json = JSON.stringify(value);
  } catch {
    // Falls through to the error below.
  }
  if (json === undefined) throw new ExpressionError(`${raw}: this value cannot be written as JSON.`);
  return json;
}

function evaluate(expression: ParsedExpression, scope: Scope, secretsUsed: Set<string>): unknown {
  const { raw, reference } = expression;
  switch (reference.kind) {
    case 'run':
      return scope.run[reference.field];
    case 'secret': {
      const value = scope.secret(reference.name);
      if (value === null) throw new ExpressionError(`${raw}: there is no secret named "${reference.name}". Add it on the Secrets page.`);
      secretsUsed.add(value);
      return value;
    }
    case 'trigger':
      if (scope.triggerBody === undefined) {
        throw new ExpressionError(`${raw}: this run was not started by a webhook, so there is no payload.`);
      }
      return dig(scope.triggerBody, reference.path, raw);
    case 'task': {
      const output = scope.taskOutput(reference.taskId);
      if (output === undefined || output === null) {
        throw new ExpressionError(`${raw}: task "${reference.taskId}" produced no output.`);
      }
      if (reference.path.length === 0) return output;
      let json: unknown;
      try {
        json = JSON.parse(output);
      } catch {
        throw new ExpressionError(`${raw}: the output of "${reference.taskId}" is not JSON, so it has no fields. Use {{tasks.${reference.taskId}.output}} for the whole text.`);
      }
      return dig(json, reference.path, raw);
    }
  }
}

/**
 * Replaces every expression in the text with its value. Secret values that
 * were inserted are added to `secretsUsed` so the caller can keep them out of
 * anything it stores.
 */
export function renderText(text: string, scope: Scope, secretsUsed: Set<string>): string {
  if (!text.includes('{{')) return text;
  const expressions = parseExpressions(text, scope.taskIds);
  let i = 0;
  return text.replace(PATTERN, () => {
    const expression = expressions[i++];
    const value = evaluate(expression, scope, secretsUsed);
    if (value === undefined) throw new ExpressionError(`${expression.raw} has no value.`);
    if (expression.asJson) return toJson(value, expression.raw);
    if (value === null) throw new ExpressionError(`${expression.raw} is empty (null). Add "| json" to send it as null.`);
    if (typeof value === 'function' || typeof value === 'symbol') throw new ExpressionError(`${expression.raw} has no value.`);
    return typeof value === 'object' ? toJson(value, expression.raw) : String(value);
  });
}

/** `renderText` applied to every string inside a config value. */
export function renderValue<T>(value: T, scope: Scope, secretsUsed: Set<string>): T {
  if (typeof value === 'string') return renderText(value, scope, secretsUsed) as T;
  if (Array.isArray(value)) return value.map((item) => renderValue(item, scope, secretsUsed)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, renderValue(item, scope, secretsUsed)])) as T;
  }
  return value;
}
