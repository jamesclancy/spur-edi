// Reads one worksheet of a workbook as lines of cells for the CSV row model (Q-743 point 2): the
// package is checked (zip, no macros, a spreadsheet workbook), `syntax.sheet` picks the sheet,
// then the sheet's rows stream out in chunks so reading can stop at the node limit (REQ-GRM-004).
import { SpurError } from '@spur/domain';
import type { CsvLine } from '../csv/tokenizer.ts';
import type { IssueLog } from '../issue-log.ts';
import {
  isDateFormat,
  isoCell,
  jsonUtf8Bytes,
  readNumber,
  serialToIso,
  shortestDecimal,
} from './cells.ts';
import { columnName, WORKBOOK_TYPES, ZipParts } from './package.ts';
import { attr, decodeXstring, parseXml, parseXmlPart } from './xml.ts';

// SPEC-Q-939 (review rounds 2 and 3, S6): a shared string is stored once but referenced by any
// number of cells, so the text a read emits can far outgrow the file. Both caps are the
// conservative reading pending the spec owner.
/** Most characters one cell may hold: Excel's own limit. */
export const MAX_XLSX_CELL_CHARS = 32_767;
/**
 * Most bytes the cell values of one read may cost as JSON in UTF-8, the engine's stored form
 * (`jsonUtf8Bytes`), each shared-string reference at its full cost.
 */
export const MAX_XLSX_TEXT_BYTES = 64 * 1024 * 1024;

/** Columns a worksheet may have: A to XFD. */
const MAX_COLUMNS = 16_384;

interface Relationship {
  readonly type: string;
  readonly target: string;
}

/** Resolves a relationship target against the folder of its source part. */
function resolve(base: string, target: string): string {
  const parts = target.startsWith('/') ? [] : base.split('/').slice(0, -1);
  for (const segment of target.split('/')) {
    if (segment === '..') parts.pop();
    else if (segment !== '.' && segment !== '') parts.push(segment);
  }
  return parts.join('/');
}

/** The relationships of `source` (`''` for the package), by id. */
function relationships(zip: ZipParts, source: string): Map<string, Relationship> {
  const slash = source.lastIndexOf('/');
  const path = `${source.slice(0, slash + 1)}_rels/${source.slice(slash + 1)}.rels`;
  const rels = new Map<string, Relationship>();
  const label = source === '' ? 'package relationships part' : 'workbook relationships part';
  const bytes = zip.read(path, label);
  if (bytes === undefined) return rels;
  parseXmlPart(label, bytes, {
    open(name, tag) {
      const id = attr(tag, 'Id');
      const target = attr(tag, 'Target');
      if (name !== 'Relationship' || id === undefined || target === undefined) return;
      if (attr(tag, 'TargetMode') === 'External') return;
      rels.set(id, { type: attr(tag, 'Type') ?? '', target: resolve(source, target) });
    },
  });
  return rels;
}

const byType = (rels: Map<string, Relationship>, suffix: string): string | undefined =>
  [...rels.values()].find((rel) => rel.type.endsWith(suffix))?.target;

function macros(): SpurError {
  return new SpurError(
    'PARSE_SYNTAX',
    'The workbook is macro-enabled; xlsx files with macros are refused',
  );
}

/** The content type of `part` from `[Content_Types].xml`. */
function contentType(zip: ZipParts, part: string): string | undefined {
  const bytes = zip.read('[Content_Types].xml', 'content types part');
  if (bytes === undefined) return undefined;
  let found: string | undefined;
  parseXmlPart('content types part', bytes, {
    open(name, tag) {
      const partName = attr(tag, 'PartName');
      if (
        name === 'Override' &&
        partName?.replace(/^\//, '').toLowerCase() === part.toLowerCase()
      ) {
        found = attr(tag, 'ContentType');
      }
    },
  });
  return found;
}

/** What the sheet reader needs from the rest of the workbook. */
interface SheetContext {
  readonly maxTextBytes: number;
  readonly bytes: Uint8Array;
  readonly strings: readonly string[];
  /** The `jsonUtf8Bytes` of each shared string, worked out once. */
  readonly weights: readonly number[];
  readonly dateStyles: ReadonlySet<number>;
  readonly date1904: boolean;
}

/** An opened workbook: the selected worksheet, ready to read. */
export interface Workbook {
  rows(log: IssueLog): Generator<CsvLine>;
}

/**
 * Opens `input` and selects the worksheet `sheet` names (default the first). Refusals throw
 * SpurError: `PARSE_SYNTAX` for a package that is not a macro-free workbook, `PARSE_STRUCTURE`
 * naming a sheet that is missing or not a worksheet (WP-705 AC3, AC5).
 */
export function openWorkbook(
  input: Uint8Array,
  sheet: string | number | undefined,
  limits: { maxPartBytes?: number; maxTotalBytes?: number; maxTextBytes?: number } = {},
): Workbook {
  const zip = new ZipParts(input, limits.maxPartBytes, limits.maxTotalBytes);
  if (zip.names.some((name) => name.toLowerCase().endsWith('vbaproject.bin'))) throw macros();
  const workbook = byType(relationships(zip, ''), '/officeDocument');
  const type = workbook === undefined ? undefined : contentType(zip, workbook);
  if (type?.includes('macroEnabled')) throw macros();
  if (workbook === undefined || type === undefined || !WORKBOOK_TYPES.has(type)) {
    throw new SpurError('PARSE_SYNTAX', 'The zip file is not an xlsx workbook');
  }
  const sheets: { name: string; id: string | undefined }[] = [];
  let date1904 = false;
  parseXmlPart('workbook part', zip.read(workbook, 'workbook part') ?? new Uint8Array(), {
    open(name, tag) {
      if (name === 'sheet')
        sheets.push({ name: attr(tag, 'name') ?? '', id: attr(tag, 'id', true) });
      const flag = attr(tag, 'date1904');
      if (name === 'workbookPr' && (flag === '1' || flag === 'true')) date1904 = true;
    },
  });
  // Q-939 point 5: names match exactly; an index counts sheets in workbook order from 1.
  const wanted = sheet ?? 1;
  const chosen =
    typeof wanted === 'number' ? sheets[wanted - 1] : sheets.find((s) => s.name === wanted);
  const label = typeof wanted === 'number' ? `number ${wanted}` : wanted;
  if (chosen === undefined) {
    throw new SpurError('PARSE_STRUCTURE', `The workbook has no sheet ${label}`, {
      details: { sheet: wanted },
    });
  }
  const rels = relationships(zip, workbook);
  const rel = chosen.id === undefined ? undefined : rels.get(chosen.id);
  const bytes = rel?.type.endsWith('/worksheet') ? zip.read(rel.target, 'worksheet') : undefined;
  if (rel === undefined || bytes === undefined) {
    throw new SpurError('PARSE_STRUCTURE', `Sheet ${label} is not a worksheet`, {
      details: { sheet: wanted },
    });
  }
  const strings = sharedStrings(zip, byType(rels, '/sharedStrings'));
  const context: SheetContext = {
    maxTextBytes: limits.maxTextBytes ?? MAX_XLSX_TEXT_BYTES,
    bytes,
    strings,
    weights: strings.map(jsonUtf8Bytes),
    dateStyles: dateStyles(zip, byType(rels, '/styles')),
    date1904,
  };
  return { rows: (log) => readSheet(context, log) };
}

function sharedStrings(zip: ZipParts, part: string | undefined): string[] {
  const label = 'shared strings part';
  const bytes = part === undefined ? undefined : zip.read(part, label);
  const out: string[] = [];
  if (bytes === undefined) return out;
  let item: string[] | undefined;
  let inText = false;
  let phonetic = 0;
  parseXmlPart(label, bytes, {
    open(name) {
      if (name === 'si') item = [];
      else if (name === 'rPh') phonetic++;
      else if (name === 't') inText = phonetic === 0;
    },
    close(name) {
      if (name === 'si') out.push(decodeXstring((item ?? []).join('')));
      else if (name === 'rPh') phonetic--;
      else if (name === 't') inText = false;
    },
    text(text) {
      if (inText) item?.push(text);
    },
  });
  return out;
}

/** Indexes of the cell formats (`cellXfs`) whose number format is a date (Q-939 point 3). */
function dateStyles(zip: ZipParts, part: string | undefined): Set<number> {
  const label = 'styles part';
  const bytes = part === undefined ? undefined : zip.read(part, label);
  const dates = new Set<number>();
  if (bytes === undefined) return dates;
  const codes = new Map<number, string>();
  const formats: number[] = [];
  let inCellXfs = false;
  parseXmlPart(label, bytes, {
    open(name, tag) {
      if (name === 'numFmt')
        codes.set(Number(attr(tag, 'numFmtId')), attr(tag, 'formatCode') ?? '');
      else if (name === 'cellXfs') inCellXfs = true;
      else if (name === 'xf' && inCellXfs) formats.push(Number(attr(tag, 'numFmtId') ?? 0));
    },
    close(name) {
      if (name === 'cellXfs') inCellXfs = false;
    },
  });
  formats.forEach((id, index) => {
    if (isDateFormat(id, codes.get(id))) dates.add(index);
  });
  return dates;
}

/** 0-based column of a cell reference such as `B7`; undefined when it is not one. */
function columnOf(ref: string): number | undefined {
  const letters = /^([A-Z]{1,3})\d+$/.exec(ref)?.[1];
  if (letters === undefined) return undefined;
  let n = 0;
  for (const ch of letters) n = n * 26 + ch.charCodeAt(0) - 64;
  return n - 1;
}

interface CellState {
  /** 0-based column, -1 when the reference is not a column A to XFD. */
  column: number;
  type: string;
  style: number;
  formula: boolean;
  value: string[] | undefined;
  inline: string[] | undefined;
  /** For a shared string, its precomputed `jsonUtf8Bytes`. */
  weight?: number;
}

/** Most rows a worksheet may have. */
const MAX_ROWS = 1_048_576;

/**
 * The rows of the worksheet. Cells are kept by column, so memory and work follow the cells
 * present, never the column letters (a lone cell at XFD costs one entry); the CSV row model
 * reads the sparse array by its keys. Rows are handed on after each small parse step.
 */
function* readSheet(context: SheetContext, log: IssueLog): Generator<CsvLine> {
  const ready: CsvLine[] = [];
  let rowNumber = 0;
  let cells = new Map<number, string>();
  let next = 0;
  let cell: CellState | undefined;
  let capture: string[] | undefined;
  let phonetic = 0;
  let emitted = 0;
  let stopped = false;
  const warn = (row: number, message: string, severity: 'warning' | 'error' = 'warning') =>
    log.push({ code: 'PARSE_SYNTAX', severity, message, segment: row });
  const parse = parseXml('worksheet', context.bytes, {
    open(name, tag) {
      if (stopped) return;
      if (name === 'row') {
        const r = Number(attr(tag, 'r'));
        rowNumber = Number.isInteger(r) && r > 0 && r <= MAX_ROWS ? r : rowNumber + 1;
        cells = new Map();
        next = 0;
      } else if (name === 'c') {
        const ref = attr(tag, 'r');
        const column = ref === undefined ? next : (columnOf(ref) ?? -1);
        cell = {
          column: column < MAX_COLUMNS ? column : -1,
          type: attr(tag, 't') ?? 'n',
          style: Number(attr(tag, 's') ?? 0),
          formula: false,
          value: undefined,
          inline: undefined,
        };
      } else if (cell !== undefined) {
        if (name === 'f') cell.formula = true;
        else if (name === 'v') capture = cell.value = [];
        else if (name === 'is') cell.inline = [];
        else if (name === 'rPh') phonetic++;
        else if (name === 't' && cell.inline !== undefined && phonetic === 0) capture = cell.inline;
      }
    },
    close(name) {
      if (stopped) return;
      if (name === 'v' || name === 't') capture = undefined;
      else if (name === 'rPh') phonetic--;
      else if (name === 'c' && cell !== undefined) {
        // Q-939: issues name the row and the computed cell, never the reference as written.
        if (cell.column < 0) {
          warn(
            rowNumber,
            `A cell in row ${rowNumber} is not in columns A to XFD; it is not read`,
            'error',
          );
        } else {
          const at = `${columnName(cell.column)}${rowNumber}`;
          const value = cellValue(cell, at, context, rowNumber, warn);
          next = cell.column + 1;
          if (value !== undefined && value.length > MAX_XLSX_CELL_CHARS) {
            warn(
              rowNumber,
              `Cell ${at} holds more than ${MAX_XLSX_CELL_CHARS} characters; it is not read`,
              'error',
            );
          } else if (value !== undefined && value !== '') {
            emitted += cell.weight ?? jsonUtf8Bytes(value);
            if (emitted > context.maxTextBytes) {
              // Stops like the node limit: the issue is kept, the rows before it stay.
              stopped = true;
              log.keep({
                code: 'PARSE_STRUCTURE',
                severity: 'error',
                message: `Row ${rowNumber} makes the cell text pass ${context.maxTextBytes} bytes as stored; the rest of the sheet is not read`,
                segment: rowNumber,
              });
            } else cells.set(cell.column, value);
          }
        }
        cell = undefined;
      } else if (name === 'row') {
        // Q-939 point 4: a row without a non-empty cell is skipped, as CSV skips blank lines.
        if (cells.size > 0) {
          const sparse: string[] = [];
          for (const column of [...cells.keys()].sort((a, b) => a - b)) {
            sparse[column] = cells.get(column) as string;
          }
          ready.push({ cells: sparse, line: rowNumber, offset: 0 });
        }
      }
    },
    text(text) {
      if (!stopped) capture?.push(text);
    },
  });
  for (const _ of parse) {
    yield* ready;
    ready.length = 0;
    if (stopped) return;
  }
}

/** The tree string of a finished cell, or undefined for an absent field (Q-743 point 3). */
function cellValue(
  c: CellState,
  at: string,
  context: SheetContext,
  row: number,
  warn: (row: number, message: string, severity?: 'warning' | 'error') => void,
): string | undefined {
  if (c.type === 'inlineStr') return decodeXstring((c.inline ?? []).join(''));
  if (c.value === undefined) {
    // WP-705 AC4: the cached value is all there is; a formula is never evaluated.
    if (c.formula) {
      warn(row, `Cell ${at} has a formula without a cached value; formulas are not evaluated`);
    }
    return undefined;
  }
  const raw = c.value.join('');
  if (raw === '' && c.type !== 's') return undefined;
  switch (c.type) {
    case 's': {
      const index = /^\d+$/.test(raw) ? Number(raw) : -1;
      const text = context.strings[index];
      c.weight = context.weights[index];
      if (text === undefined) {
        warn(row, `Cell ${at} points at a shared string the workbook does not have`, 'error');
      }
      return text;
    }
    case 'str':
      return decodeXstring(raw);
    case 'b':
      if (raw === '1' || raw === '0') return raw === '1' ? 'true' : 'false';
      warn(row, `Cell ${at} is not a valid boolean`, 'error');
      return undefined;
    case 'e':
      // Q-939 point 1: an error value is not data.
      warn(row, `Cell ${at} holds an error value; the field is left absent`);
      return undefined;
    case 'd':
      return isoCell(raw);
    default: {
      const n = readNumber(raw);
      if (n === undefined) {
        warn(row, `Cell ${at} is not a valid number`, 'error');
        return undefined;
      }
      const date = context.dateStyles.has(c.style) ? serialToIso(n, context.date1904) : undefined;
      return date ?? shortestDecimal(n);
    }
  }
}
