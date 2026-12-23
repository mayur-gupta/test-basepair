// Cron schedules: five fields (minute hour day-of-month month day-of-week),
// evaluated in a named time zone. Shared so the UI can check an expression
// and preview its next runs with exactly the logic the server uses.

interface Field {
  name: string;
  min: number;
  max: number;
  names?: string[];
}

const FIELDS: Field[] = [
  { name: 'minute', min: 0, max: 59 },
  { name: 'hour', min: 0, max: 23 },
  { name: 'day of month', min: 1, max: 31 },
  { name: 'month', min: 1, max: 12, names: ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'] },
  // 7 is accepted as Sunday too, as in most cron implementations.
  { name: 'day of week', min: 0, max: 7, names: ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] },
];

export interface CronSpec {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
  /** Whether the field was "*": cron treats the two day fields specially. */
  anyDayOfMonth: boolean;
  anyDayOfWeek: boolean;
}

function parseNumber(text: string, field: Field): number {
  const named = field.names?.indexOf(text.toUpperCase()) ?? -1;
  const value = named >= 0 ? named + field.min : /^\d+$/.test(text) ? Number(text) : NaN;
  if (!(value >= field.min && value <= field.max)) {
    throw new Error(`"${text}" is not a valid ${field.name} (${field.min}–${field.max}).`);
  }
  return value;
}

function parseField(text: string, field: Field): Set<number> {
  const values = new Set<number>();
  for (const part of text.split(',')) {
    const [range, stepText, extra] = part.split('/');
    if (!range || extra !== undefined) throw new Error(`"${part}" is not a valid ${field.name}.`);
    const step = stepText === undefined ? 1 : Number(stepText);
    if (!Number.isInteger(step) || step < 1) throw new Error(`"${part}": the step after "/" must be a whole number of 1 or more.`);

    let from: number;
    let to: number;
    if (range === '*') {
      [from, to] = [field.min, field.name === 'day of week' ? 6 : field.max];
    } else if (range.includes('-')) {
      const [a, b, more] = range.split('-');
      if (more !== undefined) throw new Error(`"${part}" is not a valid ${field.name}.`);
      [from, to] = [parseNumber(a, field), parseNumber(b, field)];
      if (from > to) throw new Error(`"${range}": the range must go from low to high.`);
    } else {
      from = parseNumber(range, field);
      // "5/15" means "from 5, every 15".
      to = stepText === undefined ? from : field.max;
    }
    for (let v = from; v <= to; v += step) values.add(field.name === 'day of week' ? v % 7 : v);
  }
  return values;
}

/** Throws an Error with a message fit for the user if the expression is not valid. */
export function parseCron(expression: string): CronSpec {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5 || parts[0] === '') {
    throw new Error('A cron expression has five parts: minute, hour, day of month, month, day of week. Example: "0 2 * * *" is every day at 02:00.');
  }
  const [minute, hour, dayOfMonth, month, dayOfWeek] = parts.map((part, i) => parseField(part, FIELDS[i]));
  return { minute, hour, dayOfMonth, month, dayOfWeek, anyDayOfMonth: parts[2] === '*', anyDayOfWeek: parts[4] === '*' };
}

export function isValidTimeZone(timeZone: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone });
    return true;
  } catch {
    return false;
  }
}

const formatters = new Map<string, Intl.DateTimeFormat>();
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** The wall-clock reading of an instant in a time zone. */
function wallClock(timestamp: number, timeZone: string) {
  let formatter = formatters.get(timeZone);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      weekday: 'short',
    });
    formatters.set(timeZone, formatter);
  }
  const parts: Record<string, string> = {};
  for (const part of formatter.formatToParts(new Date(timestamp))) parts[part.type] = part.value;
  return {
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    weekday: WEEKDAYS.indexOf(parts.weekday),
  };
}

const MINUTE = 60_000;
/** Far enough to find "29 February" from any starting point. */
const HORIZON = 9 * 366 * 24 * 60 * MINUTE;

/**
 * The first matching minute strictly after `after`, or null if the expression
 * never matches (for example 31 February).
 */
export function nextCronTime(expression: string, timeZone: string, after: number): number | null {
  const spec = parseCron(expression);
  const dayMatches = (day: number, weekday: number) => {
    if (spec.anyDayOfMonth) return spec.dayOfWeek.has(weekday);
    if (spec.anyDayOfWeek) return spec.dayOfMonth.has(day);
    // With both restricted, cron runs when either matches.
    return spec.dayOfMonth.has(day) || spec.dayOfWeek.has(weekday);
  };

  let t = Math.floor(after / MINUTE) * MINUTE + MINUTE;
  const limit = after + HORIZON;
  while (t <= limit) {
    const now = wallClock(t, timeZone);
    if (!spec.month.has(now.month) || !dayMatches(now.day, now.weekday)) {
      // Skip to the next local midnight. Around a clock change this can land
      // an hour off, which the next pass corrects.
      t += ((23 - now.hour) * 60 + (60 - now.minute)) * MINUTE;
    } else if (!spec.hour.has(now.hour)) {
      t += (60 - now.minute) * MINUTE;
    } else if (!spec.minute.has(now.minute)) {
      t += MINUTE;
    } else {
      return t;
    }
  }
  return null;
}
