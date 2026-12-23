// Example pipelines created the first time the app starts with an empty
// database, so there is something to run straight away.

import type { TaskDefinition } from '../shared/types.ts';
import type { Store } from './store.ts';

const sim = (
  id: string,
  dependsOn: string[],
  durationMs: number,
  extra: { failureRate?: number; retries?: number } = {},
): TaskDefinition => ({
  id,
  type: 'simulate',
  config: { durationMs, failureRate: extra.failureRate ?? 0 },
  dependsOn,
  retries: extra.retries ?? 0,
  timeoutMs: 30_000,
});

const EXAMPLES: Array<{ name: string; tasks: TaskDefinition[] }> = [
  {
    name: 'Broken import (example: one task always fails)',
    tasks: [
      sim('download', [], 1500),
      sim('archive_raw', ['download'], 2500),
      sim('parse', ['download'], 1200, { failureRate: 1, retries: 1 }),
      sim('store', ['parse'], 1500),
      sim('report', ['store', 'archive_raw'], 1000),
    ],
  },
  {
    name: 'Release (example: flaky test with retries)',
    tasks: [
      sim('build', [], 2000),
      sim('lint', ['build'], 1000),
      sim('unit_tests', ['build'], 2500),
      sim('integration_tests', ['build'], 3000, { failureRate: 0.5, retries: 3 }),
      sim('deploy', ['lint', 'unit_tests', 'integration_tests'], 2000),
      sim('smoke_test', ['deploy'], 1000),
    ],
  },
  {
    name: 'Nightly ETL (example)',
    tasks: [
      sim('extract_users', [], 2000),
      sim('extract_orders', [], 3500),
      sim('extract_events', [], 2800),
      sim('validate', ['extract_users', 'extract_orders', 'extract_events'], 1500),
      sim('transform', ['validate'], 2500),
      sim('load_warehouse', ['transform'], 2000),
      sim('build_report', ['transform'], 3000),
      sim('notify', ['load_warehouse', 'build_report'], 800),
    ],
  },
];

/** Returns the ids of the pipelines it created (none after the first start). */
export function seedExamples(store: Store): string[] {
  if (store.getMeta('seeded')) return [];
  return store.transaction(() => {
    const ids = EXAMPLES.map((example, i) => store.createPipeline(example.name, example.tasks, Date.now() + i).id);
    store.setMeta('seeded', '1');
    return ids;
  });
}
