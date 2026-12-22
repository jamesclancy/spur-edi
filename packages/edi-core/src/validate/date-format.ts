// Date and time `format` checks in the Q-034 token language with the Q-223 additions (dd for
// hundredths, optional parts in brackets). The format is parsed by the grammar package's
// `parseFormat`, the same parser the loader uses, so the two checks stay in step.
//
// Formats come from untrusted grammars. The loader limits their size (FORMAT_MAX_*), but this
// matcher stays cheap without those limits: it runs the parsed steps as a nondeterministic
// automaton over the value, one position at a time, and keeps each (step, position) state once.
// Only MM, CCYY and DD take part in the state, for the day-of-month check, so the work is bounded
// by steps x (value length + 1) x the few ways those three tokens can be read, never by 2^parts.
import { FORMAT_TOKEN_WIDTH, type FormatStep, type FormatToken, parseFormat } from '@spur/grammar';

const DIGITS = /^\d+$/;
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

/** Parsed steps per format; `undefined` for a format outside the language (it matches nothing). */
const compiled = new Map<string, readonly FormatStep[] | undefined>();

function stepsOf(format: string): readonly FormatStep[] | undefined {
  if (!compiled.has(format)) {
    const parsed = parseFormat(format);
    compiled.set(format, 'problem' in parsed ? undefined : parsed.steps);
  }
  return compiled.get(format);
}

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** Largest valid day for the month and year read so far (29 for February without a full year). */
function maxDay(month: number | undefined, year: number | undefined): number {
  if (month === undefined) return 31;
  if (month === 2 && year !== undefined) return isLeap(year) ? 29 : 28;
  return DAYS[month - 1] as number;
}

/** True when one token's digits are in range on their own. */
function tokenInRange(token: FormatToken, n: number): boolean {
  switch (token) {
    case 'MM':
      return n >= 1 && n <= 12;
    case 'DD':
      return n >= 1 && n <= 31;
    case 'HH':
      return n <= 23;
    case 'mm':
    case 'SS':
      return n <= 59;
    default:
      return true;
  }
}

/** A matcher thread: the next step, and the MM, CCYY and DD values read on its way. */
interface Thread {
  readonly step: number;
  readonly month?: number;
  readonly year?: number;
  readonly day?: number;
}

export interface FormatMatch {
  readonly matched: boolean;
  /** Threads the matcher processed: the measure of its work, for the complexity tests. */
  readonly steps: number;
}

/** Matches `value` against `format` and reports the work done. */
export function matchFormat(value: string, format: string): FormatMatch {
  const program = stepsOf(format);
  if (program === undefined) return { matched: false, steps: 0 };
  // Threads waiting at each value position, deduplicated by step and the values they carry.
  const pending: Map<string, Thread>[] = Array.from({ length: value.length + 1 }, () => new Map());
  const add = (pos: number, thread: Thread): void => {
    const bucket = pending[pos];
    if (bucket === undefined) return;
    const key = `${thread.step}|${thread.month}|${thread.year}|${thread.day}`;
    if (!bucket.has(key)) bucket.set(key, thread);
  };
  add(0, { step: 0 });
  let work = 0;
  for (let pos = 0; pos <= value.length; pos++) {
    const bucket = pending[pos] as Map<string, Thread>;
    // Optional steps add threads at the same position, so the bucket grows while it is walked.
    for (const thread of bucket.values()) {
      work++;
      const step = program[thread.step];
      if (step === undefined) {
        const ok =
          pos === value.length &&
          (thread.day === undefined || thread.day <= maxDay(thread.month, thread.year));
        if (ok) return { matched: true, steps: work };
        continue;
      }
      const next = thread.step + 1;
      if (step.op === 'optional') {
        add(pos, { ...thread, step: next });
        add(pos, { ...thread, step: step.skip });
      } else if (step.op === 'literal') {
        if (value.startsWith(step.text, pos))
          add(pos + step.text.length, { ...thread, step: next });
      } else {
        const width = FORMAT_TOKEN_WIDTH[step.token];
        const text = value.slice(pos, pos + width);
        if (text.length !== width || !DIGITS.test(text)) continue;
        const n = Number(text);
        if (!tokenInRange(step.token, n)) continue;
        const read =
          step.token === 'MM'
            ? { month: n }
            : step.token === 'CCYY'
              ? { year: n }
              : step.token === 'DD'
                ? { day: n }
                : {};
        add(pos + width, { ...thread, ...read, step: next });
      }
    }
  }
  return { matched: false, steps: work };
}

/** True when `value` matches `format` exactly, with every token in range. */
export function matchesFormat(value: string, format: string): boolean {
  return matchFormat(value, format).matched;
}
