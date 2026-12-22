// The X12 codec (WP-109): separators from the fixed-width ISA, the ISA/GS/ST envelope checked,
// documents returned as ST..SE byte ranges (REQ-GRM-008), behind `EditypeCodec` (REQ-GRM-014).
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import type { X12Separators } from './isa.ts';
import { scanX12Envelope, tokenizeX12 } from './tokenizer.ts';
import { X12Writer } from './writer.ts';

export {
  writeX12Interchange,
  type X12DocumentInput,
  type X12EnvelopeInfo,
  type X12EnvelopeSettings,
  type X12GroupInput,
  type X12InterchangeInput,
  x12EnvelopeInfo,
} from './envelope.ts';
export { ISA_LENGTH, ISA_WIDTHS, readIsa, type X12Separators } from './isa.ts';
export {
  MAX_X12_ELEMENT_LENGTH,
  MAX_X12_ISSUES,
  MAX_X12_SEGMENT_BYTES,
  scanX12Envelope,
  tokenizeX12,
  X12_ENVELOPE_TAGS,
  type X12Limits,
} from './tokenizer.ts';

export interface X12CodecOptions {
  /** Separators for writing; unset ones come from the grammar, then `* : ~ ^`. */
  readonly separators?: Partial<X12Separators>;
}

/**
 * An X12 codec. Reading takes the separators each interchange's ISA declares; writing uses the
 * option, grammar or default separators, fills counts and trailer control numbers, and writes no
 * line breaks, which is the canonical form. `scanEnvelope` is `scanX12Envelope` (WP-113).
 */
export function createX12Codec(options: X12CodecOptions = {}): EditypeCodec {
  return {
    editype: 'x12',
    scanEnvelope: scanX12Envelope,
    tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
      return tokenizeX12(input, grammar.grammar);
    },
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      return new X12Writer(grammar.grammar, options.separators).write(tree);
    },
  };
}

/** The X12 codec with the grammar's separators. */
export const x12Codec: EditypeCodec = createX12Codec();
