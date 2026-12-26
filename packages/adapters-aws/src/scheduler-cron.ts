import { createHash } from 'node:crypto';
import { SpurError } from '@spur/domain';

/** One cron field: its bounds and the names it accepts (index + offset is the value). */
interface FieldSpec {
  name: string;
  min: number;
  max: number;
  names?: readonly string[];
  nameOffset?: number;
  /** Where a reversed range wraps, if not at `max` (day of week wraps after 6, as in node-cron). */
  wrapMax?: number;
}

const DAY_NAMES = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const;
const MONTH_NAMES = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
] as const;

const FULL_NAMES: Readonly<Record<string, string>> = {
  sun: 'sunday',
  mon: 'monday',
  tue: 'tuesday',
  wed: 'wednesday',
  thu: 'thursday',
  fri: 'friday',
  sat: 'saturday',
  jan: 'january',
  feb: 'february',
  mar: 'march',
  apr: 'april',
  may: 'may',
  jun: 'june',
  jul: 'july',
  aug: 'august',
  sep: 'september',
  oct: 'october',
  nov: 'november',
  dec: 'december',
};

const MINUTE: FieldSpec = { name: 'minute', min: 0, max: 59 };
const HOUR: FieldSpec = { name: 'hour', min: 0, max: 23 };
const DAY_OF_MONTH: FieldSpec = { name: 'day of month', min: 1, max: 31 };
const MONTH: FieldSpec = { name: 'month', min: 1, max: 12, names: MONTH_NAMES, nameOffset: 1 };
// 0 and 7 are both Sunday, as in node-cron.
const DAY_OF_WEEK: FieldSpec = {
  name: 'day of week',
  min: 0,
  max: 7,
  names: DAY_NAMES,
  wrapMax: 6,
};

/** EventBridge Scheduler allows at most 256 characters in a schedule expression. */
const MAX_EXPRESSION = 256;

function refuse(cron: string, reason: string): SpurError {
  return new SpurError('CONFIG_INVALID', `Cron cannot run on EventBridge Scheduler: ${reason}`, {
    details: { cron },
  });
}

function parseValue(text: string, spec: FieldSpec): number | undefined {
  if (/^\d+$/.test(text)) return Number(text);
  const lower = text.toLowerCase();
  // Short (`mon`, `jan`) and full (`monday`, `january`) names, as node-cron reads them.
  const index = spec.names?.findIndex((n) => lower === n || lower === FULL_NAMES[n]) ?? -1;
  return index < 0 ? undefined : index + (spec.nameOffset ?? 0);
}

/** The values one field matches, or undefined when it is not plain cron syntax. */
function expandField(text: string, spec: FieldSpec): Set<number> | undefined {
  const values = new Set<number>();
  for (const item of text.split(',')) {
    const match = /^([^/]+)(?:\/(\d+))?$/.exec(item);
    if (match === null) return undefined;
    const [, base = '', stepText] = match;
    const step = stepText === undefined ? 1 : Number(stepText);
    let from: number | undefined;
    let to: number | undefined;
    if (base === '*') {
      from = spec.min;
      to = spec.max;
    } else if (base.includes('-')) {
      const [a = '', b = '', ...rest] = base.split('-');
      if (rest.length > 0) return undefined;
      from = parseValue(a, spec);
      to = parseValue(b, spec);
    } else {
      // node-cron rejects a step on a single value (`5/10`), so it is refused here too.
      if (stepText !== undefined) return undefined;
      from = parseValue(base, spec);
      to = from;
    }
    if (from === undefined || to === undefined || step < 1) return undefined;
    if (from < spec.min || from > spec.max || to < spec.min || to > spec.max) return undefined;
    if (from <= to) {
      for (let v = from; v <= to; v += step) values.add(v);
      continue;
    }
    // node-cron reads a reversed range as wrapping past the end (`50-10` minutes, `fri-sun`).
    const wrapMax = spec.wrapMax ?? spec.max;
    const size = wrapMax - spec.min + 1;
    const span = (((to - from) % size) + size) % size;
    for (let offset = 0; offset <= span; offset += step) {
      const v = from + offset;
      values.add(v > wrapMax ? v - size : v);
    }
  }
  return values;
}

function isFull(values: Set<number>, min: number, max: number): boolean {
  for (let v = min; v <= max; v++) if (!values.has(v)) return false;
  return true;
}

/** Sorted values as a comma list; runs of three or more become ranges. */
function formatValues(values: Iterable<number>, label: (v: number) => string): string {
  const sorted = [...new Set(values)].sort((a, b) => a - b);
  const parts: string[] = [];
  for (let i = 0; i < sorted.length; ) {
    let j = i;
    while (j + 1 < sorted.length && sorted[j + 1] === (sorted[j] as number) + 1) j++;
    const start = sorted[i] as number;
    const end = sorted[j] as number;
    if (j - i >= 2) parts.push(`${label(start)}-${label(end)}`);
    else for (let k = i; k <= j; k++) parts.push(label(sorted[k] as number));
    i = j + 1;
  }
  return parts.join(',');
}

/**
 * Converts the five-field cron the engine stores (minute hour day-of-month month day-of-week, as
 * node-cron reads it) into an EventBridge Scheduler `cron()` expression that fires at the same
 * times. node-cron requires both day fields to match, while Scheduler needs one of them to be
 * `?`, so a cron that restricts both is refused, as is anything beyond plain cron syntax (seconds,
 * `L`, `W`, `#`, nicknames). Every refusal is CONFIG_INVALID (Q-289, WP-604).
 */
export function toSchedulerCron(cron: string): string {
  const fields = cron.trim().split(/\s+/);
  if (fields.length !== 5) throw refuse(cron, 'it needs exactly five fields');
  const [minuteText, hourText, domText, monthText, dowText] = fields as [
    string,
    string,
    string,
    string,
    string,
  ];
  const specs: [string, FieldSpec][] = [
    [minuteText, MINUTE],
    [hourText, HOUR],
    [domText, DAY_OF_MONTH],
    [monthText, MONTH],
    [dowText, DAY_OF_WEEK],
  ];
  const sets = specs.map(([text, spec]) => {
    const values = expandField(text, spec);
    if (values === undefined) throw refuse(cron, `invalid ${spec.name} field`);
    return values;
  }) as [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];
  const [minutes, hours, days, months, weekdaysRaw] = sets;
  const weekdays = new Set([...weekdaysRaw].map((d) => d % 7));
  const allDays = isFull(days, 1, 31);
  const allWeekdays = isFull(weekdays, 0, 6);
  if (!allDays && !allWeekdays) {
    throw refuse(cron, 'it restricts both the day of month and the day of week');
  }
  const field = (values: Set<number>, min: number, max: number) =>
    isFull(values, min, max) ? '*' : formatValues(values, String);
  const dom = allDays && !allWeekdays ? '?' : field(days, 1, 31);
  const dow = allWeekdays
    ? '?'
    : formatValues(weekdays, (d) => (DAY_NAMES[d] as string).toUpperCase());
  const expression = `cron(${field(minutes, 0, 59)} ${field(hours, 0, 23)} ${dom} ${field(months, 1, 12)} ${dow} *)`;
  if (expression.length > MAX_EXPRESSION) throw refuse(cron, 'the expression is too long');
  return expression;
}

/** Characters and length EventBridge Scheduler allows in a schedule name. */
const SCHEDULE_NAME = /^[0-9A-Za-z_.-]{1,64}$/;
/** Prefix of a hashed name; an id that starts with it is hashed too, so names never collide. */
const HASHED_PREFIX = 'h.';

/**
 * The schedule name of a port schedule id, deterministically. An id that is already a valid name
 * (such as the engine's `poll-<uuid>`) is used as it is; any other id becomes `h.` and 62 hex
 * characters of its SHA-256.
 */
export function scheduleNameOf(id: string): string {
  if (SCHEDULE_NAME.test(id) && !id.startsWith(HASHED_PREFIX)) return id;
  return `${HASHED_PREFIX}${createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 62)}`;
}
