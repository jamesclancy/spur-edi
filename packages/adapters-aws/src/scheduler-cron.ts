import { createHash } from 'node:crypto';
import { cronProblem, isFullCronField, parseCron, SpurError } from '@spur/domain';

const DAY_LABELS = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'] as const;

/** EventBridge Scheduler allows at most 256 characters in a schedule expression. */
const MAX_EXPRESSION = 256;

function refuse(cron: string, reason: string): SpurError {
  return new SpurError('CONFIG_INVALID', `Cron cannot run on EventBridge Scheduler: ${reason}`, {
    details: { cron },
  });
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
  const problem = cronProblem(cron, 'eventbridge');
  if (problem !== undefined) throw refuse(cron, problem);
  const parsed = parseCron(cron);
  if ('problem' in parsed) throw refuse(cron, parsed.problem);
  const { minutes, hours, days, months, weekdays } = parsed.ok;
  const allWeekdays = isFullCronField(weekdays, 0, 6);
  const field = (values: ReadonlySet<number>, min: number, max: number) =>
    isFullCronField(values, min, max) ? '*' : formatValues(values, String);
  const dom = allWeekdays ? field(days, 1, 31) : '?';
  const dow = allWeekdays ? '?' : formatValues(weekdays, (d) => DAY_LABELS[d] as string);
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
