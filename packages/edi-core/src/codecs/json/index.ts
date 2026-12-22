// The JSON codec (WP-106): grammar-driven behind `EditypeCodec` (REQ-GRM-014), plus a schemaless
// mode for JSON without a grammar (Q-029).
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { IssueLog } from '../issue-log.ts';
import { GrammarTokenizer, GrammarWriter } from './grammar-mode.ts';
import { readJson } from './reader.ts';
import { encodeJson, type JsonWriteOptions } from './writer.ts';

export { bomLength, JSON_NUMBER, MAX_JSON_DEPTH } from './reader.ts';
export {
  JSON_ITEM,
  JSON_TYPES_FIELD,
  parseJsonSchemaless,
  SCHEMALESS_ROOT,
  type SchemalessParseOptions,
  type SchemalessParseResult,
  writeJsonSchemaless,
} from './schemaless.ts';
export type { JsonWriteOptions } from './writer.ts';

export type JsonCodecOptions = JsonWriteOptions;

/**
 * A grammar-driven JSON codec. Input is UTF-8 with an optional BOM (REQ-GRM-009); output is
 * UTF-8 without one, compact unless `pretty`, keys in grammar order.
 */
export function createJsonCodec(options: JsonCodecOptions = {}): EditypeCodec {
  return {
    editype: 'json',
    tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
      // The reader and the tokenizer share one issue log, so the cap counts both (Q-183).
      const log = new IssueLog();
      const read = readJson(input, log);
      const tokenizer = new GrammarTokenizer(grammar.grammar, log);
      if (read.value !== undefined) tokenizer.root(read.value);
      return { records: tokenizer.records, issues: log.issues };
    },
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      const writer = new GrammarWriter(grammar.grammar);
      const value = writer.root(tree);
      return { bytes: encodeJson(value, options), issues: writer.issues };
    },
  };
}

/** The JSON codec with compact output. */
export const jsonCodec: EditypeCodec = createJsonCodec();
