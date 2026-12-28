// The xlsx writer (Q-743 point 4): one sheet named by `syntax.sheet` (default `Sheet1`), rows
// laid out as the CSV writer lays out lines (header row, record id column, columns by position,
// composites joined by their separators), text cells for every field but simple `N` and `R`
// fields, which are number cells.
import type { CodecGrammar, WriteResult } from '../../codec.ts';
import { Decimal } from '../../decimal/number.ts';
import type { Node } from '../../tree/types.ts';
import { csvDialect } from '../csv/dialect.ts';
import { type CsvRow, CsvWriter } from '../csv/writer.ts';
import { IssueLog } from '../issue-log.ts';
import { readNumber, shortestDecimal } from './cells.ts';
import { buildXlsxWorkbook, type XlsxCell } from './package.ts';
import { hasLoneSurrogate } from './xml.ts';

const DEFAULT_SHEET = 'Sheet1';
/** Characters Excel refuses in a sheet name, and a leading or trailing apostrophe. */
const BAD_SHEET_NAME = /[[\]:*?/\\]|^'|'$/;
const NUMBER_TEXT = /^-?\d+(?:\.\d+)?$/;

export function writeXlsx(tree: Node, grammar: CodecGrammar): WriteResult {
  const doc = grammar.grammar;
  const dialect = csvDialect(doc);
  const csv = new CsvWriter(dialect);
  const rows = csv.rows(tree);
  const log = new IssueLog([...csv.issues]);
  let refused = false;
  const sheet = doc.syntax?.sheet;
  let name = DEFAULT_SHEET;
  if (typeof sheet === 'string') {
    name = sheet;
    if (BAD_SHEET_NAME.test(sheet)) {
      refused = true;
      log.push({
        code: 'SERIALIZE_INVALID',
        severity: 'error',
        message: `Sheet name ${sheet} holds a character Excel does not allow; nothing is written`,
      });
    }
  } else if (sheet !== undefined && sheet !== 1) {
    // Q-939 point 8.
    log.push({
      code: 'SERIALIZE_INVALID',
      severity: 'warning',
      message: `syntax.sheet is the index ${sheet}; the workbook's only sheet is named ${DEFAULT_SHEET}`,
    });
  }
  const sheetRows = rows.map((row) => {
    const cells = cellsOf(row, dialect);
    for (const [j, cell] of row.cells.entries()) {
      if (!hasLoneSurrogate(cell)) continue;
      refused = true;
      log.push({
        code: 'FIELD_INVALID',
        severity: 'error',
        message: `Column ${j + 1} of record ${row.recordId ?? 'header'} holds a lone surrogate, which UTF-8 cannot encode`,
        ...(row.recordId === undefined ? {} : { recordId: row.recordId }),
        ...(row.nodePath === undefined ? {} : { nodePath: row.nodePath }),
      });
    }
    return cells;
  });
  // Characters are reported, never replaced (REQ-GRM-009).
  if (refused) return { bytes: new Uint8Array(0), issues: log.issues };
  return { bytes: buildXlsxWorkbook([{ name, rows: sheetRows }]), issues: log.issues };
}

/** The cells of one row: a number for a simple `N` or `R` field, text otherwise. */
function cellsOf(row: CsvRow, dialect: ReturnType<typeof csvDialect>): XlsxCell[] {
  const defs = row.recordId === undefined ? [] : (dialect.records[row.recordId]?.fields ?? []);
  return row.cells.map((text, j): XlsxCell => {
    if (text === '') return null;
    const def = defs[j];
    if (def === undefined || def.composite !== undefined) return text;
    if (def.type !== 'N' && def.type !== 'R') return text;
    const plain = def.type === 'R' && dialect.decimalMark === ',' ? text.replace(',', '.') : text;
    if (!NUMBER_TEXT.test(plain)) return text;
    // Q-939 point 7: only a value a double holds exactly is a number cell.
    const n = readNumber(plain);
    if (n === undefined || !new Decimal(shortestDecimal(n)).eq(plain)) return text;
    return n;
  });
}
