// The fixed-width codec (WP-105) behind `EditypeCodec` (REQ-GRM-014): section 9 fixed-width
// extras `syntax.recordId`, record `recordId`, field `start`, `length`, `pad` and `align`.
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { fixedLayout } from './layout.ts';
import { tokenizeFixed } from './reader.ts';
import { FixedWriter, type LineEnding } from './writer.ts';

export { DEFAULT_ALIGN, DEFAULT_PAD } from './layout.ts';
export { FIXED_LINE_FIELD } from './reader.ts';
export type { LineEnding } from './writer.ts';

export interface FixedCodecOptions {
  /** Line ending written after every line; defaults to LF. Input may use LF or CRLF. */
  readonly lineEnding?: LineEnding;
}

/**
 * A fixed-width codec. Input is read line by line in the grammar charset (a BOM decides the
 * encoding when present); output is written in the grammar charset without a BOM, every line
 * padded to its record's full width and ended by `lineEnding`.
 */
export function createFixedCodec(options: FixedCodecOptions = {}): EditypeCodec {
  const lineEnding = options.lineEnding ?? '\n';
  return {
    editype: 'fixed',
    tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
      return tokenizeFixed(input, fixedLayout(grammar.grammar));
    },
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      const writer = new FixedWriter(fixedLayout(grammar.grammar));
      const bytes = writer.write(tree, lineEnding);
      return { bytes, issues: writer.issues };
    },
  };
}

/** The fixed-width codec with LF line endings. */
export const fixedCodec: EditypeCodec = createFixedCodec();
