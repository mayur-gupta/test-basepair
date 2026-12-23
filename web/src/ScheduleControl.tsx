// Choosing when a pipeline runs by itself: off, a fixed interval, or a cron
// expression in a time zone (with a preview of the next runs).

import { useEffect, useMemo, useState } from 'react';
import { nextCronTime, parseCron } from '../../shared/cron.ts';
import type { Pipeline } from '../../shared/types.ts';
import { api, type RequestError } from './api.ts';
import { formatInTimeZone, formatInterval, formatUntil } from './format.ts';

const INTERVALS = [30, 60, 300, 900, 3600, 21_600, 86_400];
const BROWSER_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const ZONES: string[] = (() => {
  const supported = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
  return [...new Set(['UTC', BROWSER_ZONE, ...supported])];
})();

const EXAMPLES: Array<[string, string]> = [
  ['0 2 * * *', 'every day at 02:00'],
  ['*/15 9-17 * * MON-FRI', 'every 15 minutes, 09:00–17:59, weekdays'],
  ['0 8 1 * *', '08:00 on the 1st of each month'],
];

export function ScheduleControl({
  pipeline,
  now,
  disabled,
  onError,
}: {
  pipeline: Pipeline;
  now: number;
  disabled?: boolean;
  onError: (error: RequestError | null) => void;
}) {
  const schedule = pipeline.schedule;
  const [choosingCron, setChoosingCron] = useState(false);
  const [cron, setCron] = useState(schedule?.cron ?? '0 2 * * *');
  const [zone, setZone] = useState(schedule?.timeZone ?? BROWSER_ZONE);
  const [saving, setSaving] = useState(false);

  // Follow changes made elsewhere (another tab, or our own save coming back).
  useEffect(() => {
    if (schedule?.cron) {
      setCron(schedule.cron);
      setZone(schedule.timeZone ?? BROWSER_ZONE);
    }
    setChoosingCron(false);
  }, [schedule?.cron, schedule?.timeZone, schedule?.everySeconds]);

  const preview = useMemo(() => {
    try {
      parseCron(cron);
      const times: number[] = [];
      for (let from = Date.now(); times.length < 3; ) {
        const next = nextCronTime(cron, zone, from);
        if (next === null) break;
        times.push(next);
        from = next;
      }
      return times.length > 0 ? { times } : { error: 'This expression never matches a real date.' };
    } catch (err) {
      return { error: (err as Error).message };
    }
  }, [cron, zone]);

  const save = async (body: Parameters<typeof api.setSchedule>[1]) => {
    // The controls stay focusable while saving (a disabled control would drop
    // keyboard focus), so a repeat change is ignored here.
    if (saving) return;
    setSaving(true);
    onError(null);
    try {
      // The page updates through the event stream.
      await api.setSchedule(pipeline.id, body);
    } catch (err) {
      onError(err as RequestError);
    } finally {
      setSaving(false);
    }
  };

  const showCron = choosingCron || !!schedule?.cron;
  const savedMode = schedule?.cron ? 'cron' : String(schedule?.everySeconds ?? '');
  const mode = choosingCron ? 'cron' : savedMode;
  const intervals = schedule?.everySeconds ? [...new Set([...INTERVALS, schedule.everySeconds])].sort((a, b) => a - b) : INTERVALS;
  const unchanged = cron.trim().split(/\s+/).join(' ') === schedule?.cron && zone === schedule?.timeZone;

  return (
    <>
      <select
        id="schedule"
        className="input input-inline"
        value={mode}
        disabled={disabled}
        aria-disabled={saving || undefined}
        onChange={(e) => {
          const value = e.target.value;
          if (saving) return;
          // Leave cron mode here, not only when a save comes back: picking
          // what is already saved changes nothing on the server, so nothing
          // would come back to close the cron form.
          setChoosingCron(value === 'cron');
          if (value !== 'cron' && value !== savedMode) void save({ everySeconds: value ? Number(value) : null });
        }}
      >
        <option value="">Off (run manually)</option>
        {intervals.map((seconds) => (
          <option key={seconds} value={seconds}>
            Run {formatInterval(seconds)}
          </option>
        ))}
        <option value="cron">At set times (cron)…</option>
      </select>

      {showCron ? (
        <div className="cron-form">
          <label className="field">
            <span className="field-label">Cron expression (minute hour day month weekday)</span>
            <input
              className="input mono"
              value={cron}
              onChange={(e) => setCron(e.target.value)}
              spellCheck={false}
              aria-invalid={'error' in preview}
              aria-describedby="cron-preview"
            />
          </label>
          <label className="field">
            <span className="field-label">Time zone</span>
            <select className="input" value={zone} onChange={(e) => setZone(e.target.value)}>
              {/* A zone saved through the API may go by a name this browser does not list. */}
              {[...new Set([zone, ...ZONES])].map((name) => (
                <option key={name}>{name}</option>
              ))}
            </select>
          </label>
          <button
            type="button"
            className="btn btn-primary"
            disabled={disabled || 'error' in preview}
            // Not `disabled` for these two: the button would lose focus the moment a save started or finished.
            aria-disabled={saving || unchanged || undefined}
            onClick={() => (unchanged ? undefined : save({ cron: cron.trim(), timeZone: zone }))}
          >
            {unchanged ? 'Saved' : 'Save schedule'}
          </button>
          <div id="cron-preview" className="cron-preview small">
            {'error' in preview ? (
              <span className="detail-error">{preview.error}</span>
            ) : (
              <span className="muted">Next runs: {preview.times.map((t) => formatInTimeZone(t, zone)).join(' · ')}</span>
            )}
            <div className="muted">
              Examples:{' '}
              {EXAMPLES.map(([expression, meaning], i) => (
                <span key={expression}>
                  {i > 0 ? '; ' : ''}
                  <button type="button" className="link mono" onClick={() => setCron(expression)}>
                    {expression}
                  </button>{' '}
                  {meaning}
                </span>
              ))}
            </div>
            {choosingCron && schedule?.everySeconds ? (
              <div className="muted">Still running {formatInterval(schedule.everySeconds)} until you save.</div>
            ) : null}
          </div>
        </div>
      ) : null}

      {schedule && !choosingCron ? (
        <div className="muted small">
          Next run{' '}
          {schedule.cron ? `${formatInTimeZone(schedule.nextRunAt, schedule.timeZone ?? 'UTC')} (${schedule.timeZone})` : formatUntil(schedule.nextRunAt, now)}
        </div>
      ) : null}
    </>
  );
}
