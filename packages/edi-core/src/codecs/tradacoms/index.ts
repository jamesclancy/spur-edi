// The TRADACOMS codec (WP-702): STX..END transmissions, BAT..EOB batches as functional groups and
// MHD..MTR messages as documents (section 9 "TRADACOMS", Q-741, Q-825), behind `EditypeCodec`
// (REQ-GRM-014).
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { scanTradacomsEnvelope, tokenizeTradacoms } from './tokenizer.ts';
import { TradacomsWriter } from './writer.ts';

export { TRADACOMS_ENVELOPE_TAGS, TRADACOMS_SEPARATORS } from './syntax.ts';
export {
  DEFAULT_TRADACOMS_CHARSET,
  MAX_TRADACOMS_SEGMENT_BYTES,
  scanTradacomsEnvelope,
  type TradacomsLimits,
  tokenizeTradacoms,
} from './tokenizer.ts';
export {
  type TradacomsEnvelopeInput,
  type TradacomsMessageInput,
  writeTradacomsTransmission,
} from './writer.ts';

/**
 * The TRADACOMS codec. Writing emits the records of the tree, so BAT..EOB only when the tree holds
 * them, and no line breaks, which is the canonical form.
 */
export const tradacomsCodec: EditypeCodec = {
  editype: 'tradacoms',
  scanEnvelope: scanTradacomsEnvelope,
  tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
    return tokenizeTradacoms(input, grammar.grammar);
  },
  write(tree: Node, grammar: CodecGrammar): WriteResult {
    return new TradacomsWriter(grammar.grammar).write(tree);
  },
};
