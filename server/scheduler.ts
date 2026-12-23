// Fires scheduled pipelines. Like the engine, it keeps no state of its own:
// each pipeline's next run time lives in the database, so schedules survive a
// restart.

import { nextCronTime } from '../shared/cron.ts';
import type { Pipeline } from '../shared/types.ts';
import type { Engine } from './engine.ts';
import type { ScheduleRule, Store } from './store.ts';

/** When a schedule should next fire after `now`; null if it never will. */
export function nextRun(rule: ScheduleRule, now: number): number | null {
  if (rule.cron) return nextCronTime(rule.cron, rule.timeZone ?? 'UTC', now);
  return rule.everySeconds ? now + rule.everySeconds * 1000 : null;
}

export class Scheduler {
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private store: Store,
    private engine: Engine,
    private onPipelineChanged: (pipeline: Pipeline) => void,
    private now: () => number = Date.now,
  ) {}

  start(intervalMs = 1000): void {
    this.timer = setInterval(() => {
      try {
        this.tick();
      } catch (err) {
        console.error('scheduler tick failed', err);
      }
    }, intervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  /**
   * Turn a pipeline's schedule on or off (`rule = null`). An interval first
   * fires one interval from now; a cron schedule at its next matching minute.
   * Throws if the rule can never fire.
   */
  setSchedule(pipelineId: string, rule: ScheduleRule | null): Pipeline | null {
    const next = rule ? nextRun(rule, this.now()) : null;
    if (rule && next === null) throw new Error('This schedule never runs.');
    const pipeline = this.store.setSchedule(pipelineId, rule, next);
    if (pipeline) this.onPipelineChanged(pipeline);
    return pipeline;
  }

  /**
   * Queue a run for every pipeline that is due.
   * - If the previous run is still going, this turn is skipped rather than
   *   piling up overlapping runs.
   * - After downtime a pipeline runs once, not once per missed interval.
   */
  tick(): void {
    const now = this.now();
    for (const pipeline of this.store.duePipelines(now)) {
      const rule = pipeline.schedule!;
      const next = nextRun(rule, now);
      const updated = this.store.setSchedule(pipeline.id, next === null ? null : rule, next);
      if (!this.store.hasActiveRuns(pipeline.id)) this.engine.enqueue(pipeline.id, 'schedule');
      if (updated) this.onPipelineChanged(updated);
    }
  }
}
