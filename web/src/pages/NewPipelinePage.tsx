import { type FormEvent, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from 'react-router';
import { validateGraph } from '../../../shared/dag.ts';
import type { TaskType } from '../../../shared/types.ts';
import { api, RequestError } from '../api.ts';
import { ErrorNotice } from '../components.tsx';
import { Dag } from '../Dag.tsx';
import { useActionError } from '../live.ts';

/**
 * A task as edited in the form. Dependencies point at `key` (stable) rather
 * than `id` (editable), so renaming a task keeps its links intact.
 */
interface Draft {
  key: string;
  id: string;
  type: TaskType;
  dependsOn: string[];
  durationSec: string;
  failurePct: string;
  url: string;
  method: 'GET' | 'POST';
  retries: string;
  timeoutSec: string;
}

let nextKey = 1;
const draft = (overrides: Partial<Draft> = {}): Draft => ({
  key: `t${nextKey++}`,
  id: '',
  type: 'simulate',
  dependsOn: [],
  durationSec: '2',
  failurePct: '0',
  url: '',
  method: 'GET',
  retries: '0',
  timeoutSec: '30',
  ...overrides,
});

function example(): { name: string; tasks: Draft[] } {
  const fetch = draft({ id: 'fetch', durationSec: '1.5' });
  const resize = draft({ id: 'resize', dependsOn: [fetch.key], durationSec: '3' });
  const scan = draft({ id: 'virus_scan', dependsOn: [fetch.key], durationSec: '2', failurePct: '40', retries: '2' });
  const publish = draft({ id: 'publish', dependsOn: [resize.key, scan.key], durationSec: '1' });
  return { name: 'Image upload', tasks: [fetch, resize, scan, publish] };
}

const ID_PATTERN = /^[A-Za-z0-9_.-]+$/;

/** Problems the user needs to fix before the pipeline can be saved. */
function findProblems(name: string, tasks: Draft[]): string[] {
  const problems: string[] = [];
  if (!name.trim()) problems.push('Give the pipeline a name.');
  tasks.forEach((t, i) => {
    const label = t.id.trim() || `Task ${i + 1}`;
    if (!t.id.trim()) problems.push(`Task ${i + 1} needs an id.`);
    else if (!ID_PATTERN.test(t.id.trim())) problems.push(`"${t.id}": ids may only contain letters, digits, ".", "_" and "-".`);
    if (t.type === 'simulate') {
      const duration = Number(t.durationSec);
      const pct = Number(t.failurePct);
      if (t.durationSec === '' || !(duration >= 0 && duration <= 600)) problems.push(`${label}: duration must be 0–600 seconds.`);
      if (t.failurePct === '' || !(pct >= 0 && pct <= 100)) problems.push(`${label}: failure chance must be 0–100%.`);
    } else if (!/^https?:\/\/\S+$/.test(t.url.trim())) {
      problems.push(`${label}: enter a URL starting with http:// or https://.`);
    }
    const retries = Number(t.retries);
    if (!Number.isInteger(retries) || retries < 0 || retries > 10) problems.push(`${label}: retries must be a whole number from 0 to 10.`);
    const timeout = Number(t.timeoutSec);
    if (t.timeoutSec === '' || !(timeout >= 0.1 && timeout <= 600)) problems.push(`${label}: time limit must be 0.1–600 seconds.`);
  });
  if (problems.length === 0 || tasks.every((t) => t.id.trim())) {
    const idOf = new Map(tasks.map((t) => [t.key, t.id.trim()]));
    const graph = tasks.map((t) => ({ id: t.id.trim(), dependsOn: t.dependsOn.map((k) => idOf.get(k) ?? k) }));
    for (const problem of validateGraph(graph)) if (!problems.includes(problem)) problems.push(problem);
  }
  return problems;
}

function toPayload(name: string, tasks: Draft[]) {
  const idOf = new Map(tasks.map((t) => [t.key, t.id.trim()]));
  return {
    name: name.trim(),
    tasks: tasks.map((t) => ({
      id: t.id.trim(),
      type: t.type,
      dependsOn: t.dependsOn.map((k) => idOf.get(k)!),
      retries: Number(t.retries),
      timeoutMs: Math.round(Number(t.timeoutSec) * 1000),
      config:
        t.type === 'simulate'
          ? { durationMs: Math.round(Number(t.durationSec) * 1000), failureRate: Number(t.failurePct) / 100 }
          : { url: t.url.trim(), method: t.method },
    })),
  };
}

export function NewPipelinePage() {
  const navigate = useNavigate();
  const [name, setName] = useState('');
  const [tasks, setTasks] = useState<Draft[]>(() => [draft()]);
  const [showProblems, setShowProblems] = useState(false);
  const [error, setError] = useActionError();
  const [saving, setSaving] = useState(false);
  const problemsRef = useRef<HTMLDivElement>(null);

  const problems = useMemo(() => findProblems(name, tasks), [name, tasks]);
  const nodes = useMemo(() => tasks.map((t) => ({ id: t.key, label: t.id.trim(), dependsOn: t.dependsOn })), [tasks]);

  const update = (key: string, patch: Partial<Draft>) =>
    setTasks((list) => list.map((t) => (t.key === key ? { ...t, ...patch } : t)));
  const remove = (key: string) =>
    setTasks((list) => list.filter((t) => t.key !== key).map((t) => ({ ...t, dependsOn: t.dependsOn.filter((d) => d !== key) })));
  const toggleDependency = (task: Draft, depKey: string) =>
    update(task.key, {
      dependsOn: task.dependsOn.includes(depKey) ? task.dependsOn.filter((d) => d !== depKey) : [...task.dependsOn, depKey],
    });
  const loadExample = () => {
    const filled = example();
    setName(filled.name);
    setTasks(filled.tasks);
    setShowProblems(false);
    setError(null);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (problems.length > 0) {
      setShowProblems(true);
      problemsRef.current?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const pipeline = await api.createPipeline(toPayload(name, tasks));
      navigate(`/pipelines/${pipeline.id}`);
    } catch (err) {
      setError(err instanceof RequestError ? err : new RequestError(String(err), 0));
      setSaving(false);
    }
  };

  return (
    <form onSubmit={submit} noValidate>
      <nav className="crumbs" aria-label="Breadcrumb">
        <Link to="/">Pipelines</Link> <span aria-hidden="true">/</span> <span>New pipeline</span>
      </nav>
      <div className="page-head">
        <h1>New pipeline</h1>
        <button type="button" className="btn" onClick={loadExample}>
          Fill with an example
        </button>
      </div>

      <section className="card">
        <label className="field">
          <span className="field-label">Pipeline name</span>
          <input
            className="input input-wide"
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder="e.g. Nightly export"
            maxLength={120}
            autoFocus
          />
        </label>
      </section>

      <section className="card">
        <h2>Tasks</h2>
        <p className="muted small">
          A task starts once every task it runs after has succeeded. Tasks that do not depend on each other run at the same time.
        </p>
        <ol className="task-list">
          {tasks.map((task, index) => {
            const others = tasks.filter((t) => t.key !== task.key);
            return (
              <li key={task.key} className="task-card">
                <div className="task-row">
                  <label className="field">
                    <span className="field-label">Task id</span>
                    <input
                      className="input mono"
                      value={task.id}
                      onChange={(e) => update(task.key, { id: e.target.value })}
                      placeholder={`task_${index + 1}`}
                      maxLength={64}
                      spellCheck={false}
                    />
                  </label>
                  <label className="field">
                    <span className="field-label">What it does</span>
                    <select className="input" value={task.type} onChange={(e) => update(task.key, { type: e.target.value as TaskType })}>
                      <option value="simulate">Simulated work</option>
                      <option value="http">HTTP request</option>
                    </select>
                  </label>
                  {task.type === 'simulate' ? (
                    <>
                      <label className="field field-narrow">
                        <span className="field-label">Takes (seconds)</span>
                        <input
                          className="input"
                          type="number"
                          min={0}
                          max={600}
                          step="any"
                          value={task.durationSec}
                          onChange={(e) => update(task.key, { durationSec: e.target.value })}
                        />
                      </label>
                      <label className="field field-narrow">
                        <span className="field-label">Chance of failing (%)</span>
                        <input
                          className="input"
                          type="number"
                          min={0}
                          max={100}
                          step="any"
                          value={task.failurePct}
                          onChange={(e) => update(task.key, { failurePct: e.target.value })}
                        />
                      </label>
                    </>
                  ) : (
                    <>
                      <label className="field field-narrow">
                        <span className="field-label">Method</span>
                        <select className="input" value={task.method} onChange={(e) => update(task.key, { method: e.target.value as 'GET' | 'POST' })}>
                          <option>GET</option>
                          <option>POST</option>
                        </select>
                      </label>
                      <label className="field field-grow">
                        <span className="field-label">URL (fails unless the response is 2xx)</span>
                        <input
                          className="input"
                          type="url"
                          value={task.url}
                          onChange={(e) => update(task.key, { url: e.target.value })}
                          placeholder="https://example.com/health"
                        />
                      </label>
                    </>
                  )}
                  <label className="field field-narrow">
                    <span className="field-label">Retries</span>
                    <input
                      className="input"
                      type="number"
                      min={0}
                      max={10}
                      step={1}
                      value={task.retries}
                      onChange={(e) => update(task.key, { retries: e.target.value })}
                    />
                  </label>
                  <label className="field field-narrow">
                    <span className="field-label">Time limit (seconds)</span>
                    <input
                      className="input"
                      type="number"
                      min={0.1}
                      max={600}
                      step="any"
                      value={task.timeoutSec}
                      onChange={(e) => update(task.key, { timeoutSec: e.target.value })}
                    />
                  </label>
                  <button
                    type="button"
                    className="btn btn-quiet task-remove"
                    onClick={() => remove(task.key)}
                    disabled={tasks.length === 1}
                    aria-label={`Remove ${task.id.trim() || `task ${index + 1}`}`}
                    title="Remove task"
                  >
                    ✕
                  </button>
                </div>
                {others.length > 0 ? (
                  <div className="deps" role="group" aria-label={`Tasks that ${task.id.trim() || `task ${index + 1}`} runs after`}>
                    <span className="field-label">Runs after</span>
                    {others.map((other) => {
                      const on = task.dependsOn.includes(other.key);
                      return (
                        <button
                          type="button"
                          key={other.key}
                          className={`chip mono ${on ? 'is-on' : ''}`}
                          aria-pressed={on}
                          onClick={() => toggleDependency(task, other.key)}
                        >
                          {on ? '✓ ' : ''}
                          {other.id.trim() || `task ${tasks.indexOf(other) + 1}`}
                        </button>
                      );
                    })}
                  </div>
                ) : null}
              </li>
            );
          })}
        </ol>
        <button type="button" className="btn" onClick={() => setTasks((list) => [...list, draft()])}>
          + Add task
        </button>
      </section>

      <section className="card">
        <h2>Preview</h2>
        <Dag nodes={nodes} />
      </section>

      <div ref={problemsRef}>
        {showProblems && problems.length > 0 ? (
          <div className="notice notice-error" role="alert">
            <div>
              <strong>Fix these before saving:</strong>
              <ul>
                {problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          </div>
        ) : null}
        <ErrorNotice error={error} onDismiss={() => setError(null)} />
      </div>

      <div className="form-actions">
        <Link to="/" className="btn">
          Cancel
        </Link>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {saving ? 'Saving…' : 'Create pipeline'}
        </button>
      </div>
    </form>
  );
}
