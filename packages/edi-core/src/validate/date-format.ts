// Date and time `format` checks in the Q-034 token language: CCYY, YY, MM, DD, HH, mm (minutes),
// SS and literal characters. The grammar loader has already rejected any other letter.

type Token = 'CCYY' | 'YY' | 'MM' | 'DD' | 'HH' | 'mm' | 'SS';

type Part = { readonly token: Token } | { readonly literal: string };

const TOKEN_PATTERN = /CCYY|YY|MM|DD|HH|mm|SS|[^A-Za-z]+|[A-Za-z]/g;
const WIDTH: Record<Token, number> = { CCYY: 4, YY: 2, MM: 2, DD: 2, HH: 2, mm: 2, SS: 2 };
const TOKENS = new Set<string>(Object.keys(WIDTH));
const DIGITS = /^\d+$/;
const DAYS = [31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

const compiled = new Map<string, readonly Part[]>();

function compile(format: string): readonly Part[] {
  let parts = compiled.get(format);
  if (parts === undefined) {
    parts = [...format.matchAll(TOKEN_PATTERN)].map(([text]) =>
      TOKENS.has(text) ? { token: text as Token } : { literal: text },
    );
    compiled.set(format, parts);
  }
  return parts;
}

const isLeap = (year: number): boolean => (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;

/** Largest valid day for the month and year read so far (29 for February without a full year). */
function maxDay(month: number | undefined, year: number | undefined): number {
  if (month === undefined) return 31;
  if (month === 2 && year !== undefined) return isLeap(year) ? 29 : 28;
  return DAYS[month - 1] as number;
}

/** True when `value` matches `format` exactly, with every token in range. */
export function matchesFormat(value: string, format: string): boolean {
  const read = new Map<Token, number>();
  let pos = 0;
  for (const part of compile(format)) {
    if ('literal' in part) {
      if (!value.startsWith(part.literal, pos)) return false;
      pos += part.literal.length;
      continue;
    }
    const text = value.slice(pos, pos + WIDTH[part.token]);
    if (text.length !== WIDTH[part.token] || !DIGITS.test(text)) return false;
    read.set(part.token, Number(text));
    pos += text.length;
  }
  if (pos !== value.length) return false;
  return inRange(read);
}

function inRange(read: ReadonlyMap<Token, number>): boolean {
  const month = read.get('MM');
  if (month !== undefined && (month < 1 || month > 12)) return false;
  const day = read.get('DD');
  if (day !== undefined && (day < 1 || day > maxDay(month, read.get('CCYY')))) return false;
  const hour = read.get('HH');
  if (hour !== undefined && hour > 23) return false;
  for (const token of ['mm', 'SS'] as const) {
    const n = read.get(token);
    if (n !== undefined && n > 59) return false;
  }
  return true;
}
