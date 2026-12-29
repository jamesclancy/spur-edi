// Qualifier filters on a path step (WP-832, section 9 path syntax): `NAD[3035=BY]`,
// `DTM[C507.2005=137]`. The visual mapper's filter editor builds them, and they must read back
// exactly as the runtime path parser and WP-830's graph parser read them. Literals follow
// SPEC-Q-079: bare when that reads back unchanged, else quoted, with no escapes.

export type FilterOp = '=' | '!=';

export interface StepFilter {
  /** A field address: `3035`, `C507.2005`, `C516[1].5025`. */
  field: string;
  op: FilterOp;
  value: string;
}

/** One path step: `NAME filter* index?` (section 9), so `NAD[3035=BY][2]`. */
export interface FilteredStep {
  name: string;
  filters: StepFilter[];
  /** `[n]` (1-based) or `[last]`, always the last bracket of the step. */
  index?: number | 'last';
}

/** The index bracket the runtime reads: digits or `last` then `]` (Q-029). */
const INDEX_RE = /^(?:[0-9]+|last)\]/;

const NAME = '[A-Za-z0-9_:@-]+';
const FIELD_RE = new RegExp(`^${NAME}(?:\\[[1-9][0-9]*\\])?(?:\\.${NAME})?`);
const NAME_RE = new RegExp(`^${NAME}`);

/** Whether `field` is a valid field address. */
export const isFieldAddress = (field: string): boolean => FIELD_RE.exec(field)?.[0] === field;

/** The literal as written: bare when the parser reads it back unchanged, otherwise quoted. */
export function printLiteral(value: string): string | null {
  if (value !== '' && !value.includes(']') && !/^['"=]/.test(value)) return value;
  if (!value.includes("'")) return `'${value}'`;
  if (!value.includes('"')) return `"${value}"`;
  return null;
}

const printFilter = (f: StepFilter): string | null => {
  const literal = printLiteral(f.value);
  return literal === null || !isFieldAddress(f.field) ? null : `[${f.field}${f.op}${literal}]`;
};

/** `SEG[field=value]…`; throws when a value holds both quote characters or a field is invalid. */
export function printFilteredStep(step: FilteredStep): string {
  const parts = step.filters.map(printFilter);
  if (parts.some((p) => p === null) || NAME_RE.exec(step.name)?.[0] !== step.name) {
    throw new Error('the filter cannot be written as a path step');
  }
  const { index } = step;
  if (index !== undefined && index !== 'last' && !(Number.isInteger(index) && index > 0)) {
    throw new Error('the step index must be a positive integer or last');
  }
  return `${step.name}${parts.join('')}${index === undefined ? '' : `[${index}]`}`;
}

/** A step as read, with each filter's text as written so an edit leaves the others untouched. */
interface ScannedStep {
  name: string;
  filters: Array<StepFilter & { raw: string }>;
  index?: number | 'last';
  indexRaw: string;
}

function scanStep(text: string): ScannedStep | null {
  const name = NAME_RE.exec(text)?.[0];
  if (!name) return null;
  const filters: ScannedStep['filters'] = [];
  let index: FilteredStep['index'];
  let indexRaw = '';
  let pos = name.length;
  while (pos < text.length) {
    const open = pos;
    // An index must be the last bracket of a step (runtime `readStep`).
    if (text[pos] !== '[' || index !== undefined) return null;
    pos += 1;
    const indexText = INDEX_RE.exec(text.slice(pos))?.[0];
    if (indexText) {
      const raw = indexText.slice(0, -1);
      if (raw !== 'last' && !/^[1-9][0-9]*$/.test(raw)) return null;
      index = raw === 'last' ? 'last' : Number(raw);
      pos += indexText.length;
      indexRaw = text.slice(open, pos);
      continue;
    }
    const field = FIELD_RE.exec(text.slice(pos))?.[0];
    if (!field) return null;
    pos += field.length;
    const op: FilterOp | null = text.startsWith('!=', pos) ? '!=' : text[pos] === '=' ? '=' : null;
    if (!op) return null;
    pos += op.length;
    const quote = text[pos];
    let value: string;
    if (quote === "'" || quote === '"') {
      const end = text.indexOf(quote, pos + 1);
      if (end < 0) return null;
      value = text.slice(pos + 1, end);
      pos = end + 1;
    } else {
      if (quote === '=') return null;
      const end = text.indexOf(']', pos);
      if (end <= pos) return null;
      value = text.slice(pos, end);
      pos = end;
    }
    if (text[pos] !== ']') return null;
    pos += 1;
    filters.push({ field, op, value, raw: text.slice(open, pos) });
  }
  return { name, filters, ...(index === undefined ? {} : { index }), indexRaw };
}

/** Reads one step with its filters and index, as the runtime does; null when it is not one. */
export function parseFilteredStep(text: string): FilteredStep | null {
  const step = scanStep(text);
  if (!step) return null;
  const filters = step.filters.map(({ field, op, value }) => ({ field, op, value }));
  return step.index === undefined
    ? { name: step.name, filters }
    : { name: step.name, filters, index: step.index };
}

/** Splits a path at `/` outside brackets and quotes. */
export function splitSteps(path: string): string[] {
  const steps: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let current = '';
  for (const ch of path) {
    if (quote) {
      if (ch === quote) quote = null;
    } else if (depth > 0 && (ch === "'" || ch === '"')) quote = ch;
    else if (ch === '[') depth += 1;
    else if (ch === ']') depth = Math.max(0, depth - 1);
    if (ch === '/' && depth === 0 && !quote) {
      steps.push(current);
      current = '';
    } else current += ch;
  }
  steps.push(current);
  return steps;
}

/** The last step of `path` with its filters and index, or null when it cannot be read. */
export function lastStep(path: string): FilteredStep | null {
  return parseFilteredStep(splitSteps(path).at(-1) ?? '');
}

/**
 * `path` with its last step's filter on `filter.field` replaced by `filter` (or added), so
 * `setStepFilter('SG2/NAD', {field: '3035', op: '=', value: 'BY'})` is `SG2/NAD[3035=BY]`.
 * Every other filter, the index and the earlier steps stay exactly as written.
 */
export function setStepFilter(path: string, filter: StepFilter): string {
  const steps = splitSteps(path);
  const step = scanStep(steps.at(-1) ?? '');
  // Never rewrite a step that cannot be read: its filters or index would be lost.
  if (!step) throw new Error('the last step of the path cannot be read');
  const printed = printFilteredStep({ name: step.name, filters: [filter] }).slice(step.name.length);
  const at = step.filters.findIndex((f) => f.field === filter.field);
  const filters = step.filters.map((f, i) => (i === at ? printed : f.raw));
  if (at < 0) filters.push(printed);
  steps[steps.length - 1] = `${step.name}${filters.join('')}${step.indexRaw}`;
  return steps.join('/');
}
