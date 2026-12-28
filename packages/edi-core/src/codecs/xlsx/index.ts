// The xlsx codec (WP-705, Q-743): one worksheet of an Office Open XML workbook read as records,
// rows mapping to records as CSV lines do (`header`, `recordIdColumn`, columns by position), and
// a tree written as a one-sheet workbook. A workbook is read whole (exempt from the streaming
// factor of REQ-GRM-005), bounded by the part size cap and by `MAX_TREE_NODES`. No
// `scanEnvelope`: xlsx files are not chunked.
import { SpurError } from '@spur/domain';
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import { MAX_TREE_NODES } from '../../tree/schema.ts';
import type { Node } from '../../tree/types.ts';
import { csvDialect } from '../csv/dialect.ts';
import { CsvRecordReader } from '../csv/reader.ts';
import type { CsvLine } from '../csv/tokenizer.ts';
import { IssueLog } from '../issue-log.ts';
import { openWorkbook } from './reader.ts';

export { MAX_XLSX_CELL_CHARS, MAX_XLSX_TEXT_BYTES } from './reader.ts';

import { writeXlsx } from './writer.ts';

export { isDateFormat, jsonUtf8Bytes } from './cells.ts';
export {
  buildXlsxWorkbook,
  MAX_XLSX_PART_BYTES,
  MAX_XLSX_TOTAL_BYTES,
  type XlsxBuildOptions,
  type XlsxCell,
  type XlsxDateCell,
  type XlsxFormulaCell,
  type XlsxSheet,
} from './package.ts';

export interface XlsxCodecOptions {
  /** Node limit of a parse; at most `MAX_TREE_NODES` (tests set it lower). */
  readonly maxNodes?: number;
  /** Most bytes one part may inflate to (Q-939 point 6). */
  readonly maxPartBytes?: number;
  /** Most bytes all parts read may inflate to (Q-939 point 6). */
  readonly maxTotalBytes?: number;
  /** Most bytes of cell values, as stored JSON in UTF-8, one read may emit (SPEC-Q-939). */
  readonly maxTextBytes?: number;
}

/** Turns a refusal into the issue that stops reading; anything else is rethrown. */
function stop(error: unknown, log: IssueLog): void {
  if (
    !(error instanceof SpurError) ||
    (error.code !== 'PARSE_SYNTAX' && error.code !== 'PARSE_STRUCTURE')
  ) {
    throw error;
  }
  log.keep({ code: error.code, severity: 'error', message: error.message });
}

/** Rows of the sheet; a part that turns out malformed midway stops the rows with its issue. */
function* guarded(rows: Generator<CsvLine>, log: IssueLog): Generator<CsvLine> {
  try {
    yield* rows;
  } catch (error) {
    stop(error, log);
  }
}

export function createXlsxCodec(options: XlsxCodecOptions = {}): EditypeCodec {
  const maxNodes = options.maxNodes ?? MAX_TREE_NODES;
  return {
    editype: 'xlsx',
    tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
      const dialect = csvDialect(grammar.grammar);
      const log = new IssueLog();
      let rows: Generator<CsvLine>;
      try {
        rows = openWorkbook(input, grammar.grammar.syntax?.sheet, options).rows(log);
      } catch (error) {
        stop(error, log);
        return { records: [], issues: log.issues };
      }
      const reader = new CsvRecordReader(dialect, log, maxNodes, 'row');
      return { records: reader.records(guarded(rows, log)), issues: log.issues };
    },
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      return writeXlsx(tree, grammar);
    },
  };
}

/** The xlsx codec. */
export const xlsxCodec: EditypeCodec = createXlsxCodec();
