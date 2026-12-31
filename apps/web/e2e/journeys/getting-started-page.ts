// WP-904: reads the step tables and file blocks of docs/guide/getting-started.md, so that the
// @getting-started stack journey performs the page's steps with the page's values. A step is a
// heading with an explicit `{#step-…}` anchor; its tables are the Markdown tables up to the next
// heading of any level. A file block is a fenced code block whose info string has `file=<name>`.
// Plain Node, no Markdown library: the format is this small on purpose.

/** The steps of the page, in the order the journey performs them. */
export const GETTING_STARTED_STEPS = [
  'step-sign-in',
  'step-partner',
  'step-channel-in',
  'step-channel-out',
  'step-grammar',
  'step-mapping',
  'step-test-case',
  'step-rule',
  'step-route',
  'step-run',
  'step-follow',
  'step-delivered',
] as const;

export interface GuideTable {
  headers: string[];
  /** Each row's cells; a cell holds its backticked values, or its plain text as one value. */
  rows: string[][][];
}

export interface GuideStep {
  id: string;
  title: string;
  /** The first backticked console path (`/t/…`) in the step's text. */
  screen?: string;
  tables: GuideTable[];
}

export interface GuidePage {
  steps: Map<string, GuideStep>;
  /** File blocks by name, each with a final newline. */
  files: Map<string, string>;
}

const HEADING = /^#{1,6}\s+(.*?)\s*$/;
const STEP_ANCHOR = /^(.*?)\s*\{#(step-[a-z0-9-]+)\}$/;
const FENCE = /^(`{3,})(.*)$/;
const SEPARATOR = /^\|(\s*:?-{3,}:?\s*\|)+\s*$/;
const SCREEN = /`(\/t\/[^`\s]+)`/;

/** Splits a table row on unescaped pipes; `\|` stays in the cell as `|`. */
function cellsOf(line: string): string[] {
  const inner = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  return inner.split(/(?<!\\)\|/).map((c) => c.trim().replaceAll('\\|', '|'));
}

/** A cell's backticked values, or its text as one value when it has none. */
function valuesOf(cell: string): string[] {
  const ticked = [...cell.matchAll(/`([^`]*)`/g)].map((m) => m[1] ?? '');
  return ticked.length > 0 ? ticked : [cell];
}

/** Parses the page; throws on anything the journey could not follow. */
export function parseGuidePage(markdown: string): GuidePage {
  const steps = new Map<string, GuideStep>();
  const files = new Map<string, string>();
  const lines = markdown.split('\n');
  let step: GuideStep | undefined;
  let table: GuideTable | undefined;

  const close = () => {
    if (step && step.tables.length === 0) throw new Error(`${step.id} has no table`);
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    const fence = FENCE.exec(line);
    if (fence) {
      // Skip the block whole; keep it when it names a file.
      const [, ticks = '```', info = ''] = fence;
      const name = /(?:^|\s)file=(\S+)/.exec(info)?.[1];
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && !(lines[j] ?? '').startsWith(ticks)) {
        body.push(lines[j] ?? '');
        j += 1;
      }
      if (j >= lines.length) throw new Error(`the code block ${name ?? ''} is never closed`);
      if (name !== undefined) {
        if (files.has(name)) throw new Error(`file ${name} is on the page more than once`);
        files.set(name, `${body.join('\n')}\n`);
      }
      table = undefined;
      i = j;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      close();
      table = undefined;
      const anchor = STEP_ANCHOR.exec(heading[1] ?? '');
      if (!anchor) {
        step = undefined;
        continue;
      }
      const [, title = '', id = ''] = anchor;
      if (steps.has(id)) throw new Error(`step ${id} is on the page more than once`);
      step = { id, title, tables: [] };
      steps.set(id, step);
      continue;
    }
    if (!step) continue;
    if (step.screen === undefined) {
      const screen = SCREEN.exec(line)?.[1];
      if (screen !== undefined) step.screen = screen;
    }
    if (!line.trimStart().startsWith('|')) {
      table = undefined;
      continue;
    }
    if (table === undefined) {
      // A header row, then its separator row.
      if (!SEPARATOR.test((lines[i + 1] ?? '').trim())) continue;
      table = { headers: cellsOf(line), rows: [] };
      step.tables.push(table);
      i += 1;
      continue;
    }
    const cells = cellsOf(line);
    if (cells.length !== table.headers.length) {
      throw new Error(
        `${step.id}: a row has ${cells.length} cells but the table has ${table.headers.length} columns`,
      );
    }
    table.rows.push(cells.map(valuesOf));
  }
  close();
  return { steps, files };
}

function tableOf(page: GuidePage, id: string, index: number): GuideTable {
  const step = page.steps.get(id);
  if (!step) throw new Error(`the page has no step ${id}`);
  const table = step.tables[index];
  if (!table) throw new Error(`${id} has no table ${index + 1}`);
  return table;
}

/** A `Field | Value` table of a step as field and value pairs, in page order. */
export function fieldsOf(
  page: GuidePage,
  id: string,
  index = 0,
): { field: string; value: string }[] {
  const table = tableOf(page, id, index);
  if (table.headers.join('|') !== 'Field|Value') {
    throw new Error(`${id} table ${index + 1} is not a Field | Value table`);
  }
  return table.rows.map(([field = [], value = []]) => ({
    field: field.join(' '),
    value: value.join(' '),
  }));
}

/** Any table of a step as rows keyed by header, each cell's values in a list. */
export function rowsOf(page: GuidePage, id: string, index = 0): Record<string, string[]>[] {
  const table = tableOf(page, id, index);
  return table.rows.map((row) =>
    Object.fromEntries(table.headers.map((h, n) => [h, row[n] ?? []] as const)),
  );
}

/** Replaces the page's own placeholders, such as `{demo}`; any other `{…}` stays as it is. */
export function substitute(value: string, vars: Readonly<Record<string, string>>): string {
  return value.replace(/\{(\w+)\}/g, (whole, name: string) => vars[name] ?? whole);
}
