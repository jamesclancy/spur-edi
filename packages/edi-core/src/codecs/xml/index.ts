// The XML codec (WP-107): a streaming `saxes` tokenizer and a writer behind `EditypeCodec`
// (REQ-GRM-014), with namespaces resolved through the grammar's prefix table (Q-029, Q-166).
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { tokenizeXml } from './tokenizer.ts';
import { type XmlWriteOptions, XmlWriter } from './writer.ts';

export {
  MAX_XML_DEPTH,
  MAX_XML_ELEMENTS,
  MAX_XML_ISSUES,
  tokenizeXml,
  type XmlLimits,
  XmlTokenizer,
} from './tokenizer.ts';
export { escapeAttribute, escapeText, type XmlWriteOptions } from './writer.ts';

export type XmlCodecOptions = XmlWriteOptions;

/**
 * An XML codec. Input encoding comes from the BOM or the prolog, UTF-8 by default (REQ-GRM-009);
 * output uses the grammar's charset (UTF-8 by default) with a prolog naming it, compact unless
 * `pretty`. A document that is not well-formed yields one `PARSE_SYNTAX` issue and no records.
 */
export function createXmlCodec(options: XmlCodecOptions = {}): EditypeCodec {
  return {
    editype: 'xml',
    tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
      const tokenizer = tokenizeXml(input, grammar.grammar);
      return { records: tokenizer.failed ? [] : tokenizer.records, issues: tokenizer.issues };
    },
    write(tree: Node, grammar: CodecGrammar): WriteResult {
      const writer = new XmlWriter(grammar.grammar, options);
      const bytes = writer.write(tree);
      return { bytes, issues: writer.issues };
    },
  };
}

/** The XML codec with compact output. */
export const xmlCodec: EditypeCodec = createXmlCodec();
