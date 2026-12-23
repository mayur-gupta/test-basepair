export function formatDuration(ms: number): string {
  if (ms < 0) ms = 0;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = String(totalSeconds % 60).padStart(2, '0');
  if (minutes < 60) return `${minutes}m ${seconds}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`;
}

/** Elapsed time of something that may still be going. */
export function elapsed(startedAt: number | null, finishedAt: number | null, now: number): string {
  if (startedAt === null) return '–';
  return formatDuration((finishedAt ?? now) - startedAt);
}

export function formatTime(timestamp: number | null): string {
  if (timestamp === null) return '–';
  const date = new Date(timestamp);
  const time = date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  const sameDay = date.toDateString() === new Date().toDateString();
  return sameDay ? time : `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })}, ${time}`;
}

import type { RunTrigger, Schedule } from '../../shared/types.ts';

const TRIGGER_LABELS: Record<RunTrigger, string> = { manual: 'Manual', schedule: 'Schedule', webhook: 'Webhook' };
export const triggerLabel = (trigger: RunTrigger) => TRIGGER_LABELS[trigger];

/** A moment shown on the clock of a given time zone: "Thu, Jan 2, 02:00". */
export function formatInTimeZone(timestamp: number, timeZone: string): string {
  return new Date(timestamp).toLocaleString([], {
    timeZone,
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
}

/** "every 5 min", or the cron expression with its time zone. */
export function describeSchedule(schedule: Schedule): string {
  if (schedule.cron) return `at ${schedule.cron} (${schedule.timeZone})`;
  return formatInterval(schedule.everySeconds ?? 0);
}

/** "every 5 min", "every 2 h" */
export function formatInterval(seconds: number): string {
  if (seconds < 60) return `every ${seconds} s`;
  if (seconds < 3600) return `every ${Math.round(seconds / 60)} min`;
  if (seconds < 86_400) return `every ${Math.round(seconds / 3600)} h`;
  return seconds === 86_400 ? 'every day' : `every ${Math.round(seconds / 86_400)} days`;
}

/** Time until a moment in the future: "in 42s", "in 3 min". */
export function formatUntil(timestamp: number, now: number): string {
  const seconds = Math.round((timestamp - now) / 1000);
  if (seconds <= 0) return 'any moment';
  if (seconds < 60) return `in ${seconds}s`;
  if (seconds < 3600) return `in ${Math.round(seconds / 60)} min`;
  if (seconds < 86_400) return `in ${Math.round(seconds / 3600)} h`;
  return `on ${formatTime(timestamp)}`;
}

export function formatRelative(timestamp: number, now: number): string {
  const seconds = Math.max(0, Math.round((now - timestamp) / 1000));
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return formatTime(timestamp);
}
