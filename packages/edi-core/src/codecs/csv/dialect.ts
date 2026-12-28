// The CSV settings a grammar gives (section 9 CSV extras), resolved once per tokenize or write.

import type { ErrorSeverity } from '@spur/domain';
import { SpurError } from '@spur/domain';
import type { DecimalMark, GrammarDocument, RecordDef, StructureNode } from '@spur/grammar';
import { type Charset, resolveCharset } from '../../charset/index.ts';
import { nodeBounds } from '../node-bound.ts';

/** Prefix of the field key that keeps a column or component the grammar does not define. */
export const CSV_EXTRA_PREFIX = '_';

export interface CsvDialect {
  readonly delimiter: string;
  readonly quote: string;
  readonly header: boolean;
  /** 1-based column holding the record id (Q-018); unset when the grammar has a single record. */
  readonly recordIdColumn?: number;
  /** The record every line maps to when `recordIdColumn` is unset. */
  readonly singleRecord?: string;
  /** The record whose field ids the header row lists (SPEC-Q-158 point 1). */
  readonly headerRecord?: string;
  readonly component?: string;
  readonly repetition?: string;
  readonly charset: Charset;
  readonly decimalMark: DecimalMark;
  readonly records: Readonly<Record<string, RecordDef>>;
  /** Severity of columns and components the grammar does not define (SPEC-Q-158 point 4). */
  readonly unknown: ErrorSeverity;
  /** Most tree nodes one record token can add, by record id (Q-183). */
  readonly nodeBound: ReadonlyMap<string, number>;
}

/** Record ids of the structure, depth-first, each once. */
function structureRecords(nodes: readonly StructureNode[], out: Set<string>): Set<string> {
  for (const node of nodes) {
    if (node.group === undefined) out.add(node.record);
    else structureRecords(node.children, out);
  }
  return out;
}

/** `CSV`, or `XLSX` for the xlsx codec, which shares the row model (WP-705). */
const label = (grammar: GrammarDocument): string => grammar.editype.toUpperCase();

/** Reads the CSV settings of `grammar`; defaults are `,` and `"`, no header (RFC 4180). */
export function csvDialect(grammar: GrammarDocument): CsvDialect {
  const syntax = grammar.syntax ?? {};
  const ids = [...structureRecords(grammar.structure ?? [], new Set())];
  const recordIdColumn = syntax.recordIdColumn;
  if (recordIdColumn === undefined && ids.length !== 1) {
    throw new SpurError(
      'GRAMMAR_INVALID',
      `${label(grammar)} grammar ${grammar.messageType} needs recordIdColumn when its structure has ${ids.length} records`,
      { details: { messageType: grammar.messageType, records: ids.length } },
    );
  }
  const delimiter = syntax.delimiter ?? ',';
  const quote = syntax.quote ?? '"';
  if (delimiter === quote || [delimiter, quote].some((c) => c === '\r' || c === '\n')) {
    throw new SpurError(
      'GRAMMAR_INVALID',
      `CSV grammar ${grammar.messageType} needs a delimiter and quote that differ and are not CR or LF`,
      { details: { messageType: grammar.messageType } },
    );
  }
  const separators = syntax.separators ?? {};
  return {
    delimiter,
    quote,
    header: syntax.header ?? false,
    ...(recordIdColumn === undefined ? { singleRecord: ids[0] } : { recordIdColumn }),
    ...(ids[0] === undefined ? {} : { headerRecord: ids[0] }),
    ...(separators.component === undefined ? {} : { component: separators.component }),
    ...(separators.repetition === undefined ? {} : { repetition: separators.repetition }),
    charset: resolveCharset(syntax.charset),
    decimalMark: syntax.decimalMark ?? '.',
    records: grammar.records ?? {},
    unknown: syntax.strictness?.unknownRecord === 'warn' ? 'warning' : 'error',
    nodeBound: nodeBounds(grammar.structure ?? []),
  };
}
