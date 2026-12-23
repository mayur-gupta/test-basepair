// Fires scheduled pipelines. Like the engine, it keeps no state of its own:
// each pipeline's next run time lives in the database, so schedules survive a
// restart.

import type { Pipeline } from '../shared/types.ts';
import type { Engine } from './engine.ts';
import type { Store } from './store.ts';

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

  /** Turn a pipeline's schedule on (first run one interval from now) or off. */
  setSchedule(pipelineId: string, everySeconds: number | null): Pipeline | null {
    const next = everySeconds === null ? null : this.now() + everySeconds * 1000;
    const pipeline = this.store.setSchedule(pipelineId, everySeconds, next);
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
      const updated = this.store.setSchedule(pipeline.id, pipeline.schedule!.everySeconds, now + pipeline.schedule!.everySeconds * 1000);
      if (!this.store.hasActiveRuns(pipeline.id)) this.engine.enqueue(pipeline.id, 'schedule');
      if (updated) this.onPipelineChanged(updated);
    }
  }
}
