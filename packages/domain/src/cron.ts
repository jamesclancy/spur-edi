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

const SECOND: FieldSpec = { name: 'second', min: 0, max: 59 };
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

/** Whether `values` holds every value from `min` to `max`. */
export function isFullCronField(values: ReadonlySet<number>, min: number, max: number): boolean {
  for (let v = min; v <= max; v++) if (!values.has(v)) return false;
  return true;
}

/** The most days each month has, January first; 29 February comes round. */
const MONTH_DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

/** Whether some month of `months` has a day of `days`; `31 2` (31 February) never comes. */
function dateOccurs(days: ReadonlySet<number>, months: ReadonlySet<number>): boolean {
  const first = Math.min(...days);
  return [...months].some((month) => first <= (MONTH_DAYS[month - 1] as number));
}

/** The longest cron a schedule store accepts. */
export const MAX_CRON_LENGTH = 200;

/** The values each field of a cron matches. */
export interface ParsedCron {
  /** Present when the cron has node-cron's optional leading seconds field. */
  seconds?: ReadonlySet<number>;
  minutes: ReadonlySet<number>;
  hours: ReadonlySet<number>;
  days: ReadonlySet<number>;
  months: ReadonlySet<number>;
  /** 0 (Sunday) to 6. */
  weekdays: ReadonlySet<number>;
}

/**
 * Reads a cron as node-cron does: minute, hour, day of month, month and day of week, after an
 * optional seconds field. Anything beyond plain cron syntax (`L`, `W`, `#`, nicknames) is a
 * problem, and so is a date that never comes, which node-cron refuses; each is described without
 * the value.
 */
export function parseCron(cron: string): { ok: ParsedCron } | { problem: string } {
  if (cron.length > MAX_CRON_LENGTH) {
    return { problem: `it is longer than ${MAX_CRON_LENGTH} characters` };
  }
  // Spaces only, as node-cron: a tab or a line break stays in its field, which is then invalid.
  const fields = cron.split(' ').filter((field) => field !== '');
  if (fields.length !== 5 && fields.length !== 6) {
    return { problem: 'it needs five fields: minute, hour, day of month, month, day of week' };
  }
  const specs = [MINUTE, HOUR, DAY_OF_MONTH, MONTH, DAY_OF_WEEK];
  if (fields.length === 6) specs.unshift(SECOND);
  const sets: Set<number>[] = [];
  for (const [i, spec] of specs.entries()) {
    const values = expandField(fields[i] as string, spec);
    if (values === undefined) return { problem: `invalid ${spec.name} field` };
    sets.push(values);
  }
  const seconds = fields.length === 6 ? sets.shift() : undefined;
  const [minutes, hours, days, months, weekdays] = sets as [
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
    Set<number>,
  ];
  if (!dateOccurs(days, months)) return { problem: 'its day never occurs in its months' };
  return {
    ok: {
      ...(seconds === undefined ? {} : { seconds }),
      minutes,
      hours,
      days,
      months,
      weekdays: new Set([...weekdays].map((d) => d % 7)),
    },
  };
}

/** What runs a deployment's schedules: EventBridge Scheduler under `aws`, else node-cron. */
export type CronScheduler = 'eventbridge' | 'node-cron';

/**
 * Why `scheduler` cannot run `cron`, or undefined when it can. EventBridge Scheduler has no
 * seconds field and cannot restrict both day fields at once.
 */
export function cronProblem(cron: string, scheduler: CronScheduler): string | undefined {
  const parsed = parseCron(cron);
  if ('problem' in parsed) return parsed.problem;
  if (scheduler === 'node-cron') return undefined;
  const { seconds, days, weekdays } = parsed.ok;
  if (seconds !== undefined) return 'it needs exactly five fields';
  if (!isFullCronField(days, 1, 31) && !isFullCronField(weekdays, 0, 6)) {
    return 'it restricts both the day of month and the day of week';
  }
  return undefined;
}
