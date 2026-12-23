// The CSV codec (WP-104): grammar-driven behind `EditypeCodec` (REQ-GRM-014). A CSV document is
// one CSV file (section 3). The grammar gives the delimiter, quote character, header row and
// record id column (section 9 CSV extras) and the charset (REQ-GRM-009, UTF-8 by default).
import { SpurError } from '@spur/domain';
import { readingCharset } from '../../charset/byte-order.ts';
import { decode, detectBom } from '../../charset/index.ts';
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { ByteCounter } from './bytes.ts';
import { csvDialect } from './dialect.ts';
import { CsvRecordReader } from './reader.ts';
import { tokenizeCsv } from './tokenizer.ts';
import { CsvWriter } from './writer.ts';

export { CSV_EXTRA_PREFIX } from './dialect.ts';
export { CSV_LINE_END } from './writer.ts';

/**
 * Creates the CSV codec. `tokenize` returns its records as a single-pass lazy iterable, so lines
 * stream into the structure engine (REQ-GRM-005); `issues` is complete once it has been iterated.
 */
export function createCsvCodec(): EditypeCodec {
  return {
    editype: 'csv',
    tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
      const dialect = csvDialect(grammar.grammar);
      const log = new IssueLog();
      const bom = detectBom(input);
      // SPEC-Q-210: one byte order for the whole input; plain UTF-16 without a BOM is big-endian.
      const charset = readingCharset(dialect.charset, bom);
      let text: string;
      try {
        text = decode(input, charset);
      } catch (error) {
        if (!(error instanceof SpurError) || error.code !== 'PARSE_SYNTAX') throw error;
        // REQ-GRM-004: the issue says where the bad bytes start (WP-112).
        const offset = (error.details as { offset?: unknown } | undefined)?.offset;
        log.keep({
          code: 'PARSE_SYNTAX',
          severity: 'error',
          message: error.message,
          ...(typeof offset === 'number' ? { offset } : {}),
        });
        return { records: [], issues: log.issues };
      }
      const bytes = new ByteCounter(text, charset.encoding, bom?.length ?? 0);
      const lines = tokenizeCsv(text, dialect, bytes, log);
      return { records: new CsvRecordReader(dialect, log).records(lines), issues: log.issues };
    },
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      const writer = new CsvWriter(csvDialect(grammar.grammar));
      const bytes = writer.write(tree);
      return { bytes, issues: writer.issues };
    },
  };
}

/** The CSV codec. */
export const csvCodec: EditypeCodec = createCsvCodec();
