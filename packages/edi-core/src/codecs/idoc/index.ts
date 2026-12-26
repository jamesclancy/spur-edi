// The SAP IDoc flat file codec (WP-704) behind `EditypeCodec` (REQ-GRM-014): record type version
// 40 only (Q-742 point 1); IDoc XML uses the `xml` editype. Layout in `records.ts` (provisional,
// SPEC-Q-826); data segments are fixed-width records named by `SEGNAM` (section 9).
import type { CodecGrammar, EditypeCodec, TokenizeResult, WriteResult } from '../../codec.ts';
import type { Node } from '../../tree/types.ts';
import { idocLayout } from './layout.ts';
import { tokenizeIdoc } from './reader.ts';
import { scanIdoc } from './scan.ts';
import { IdocWriter } from './writer.ts';

export { tokenizeIdoc } from './reader.ts';
export {
  CONTROL_FIELDS as IDOC_CONTROL_FIELDS,
  CONTROL_RECORD as IDOC_CONTROL_RECORD,
  idocMessageType,
} from './records.ts';
export { scanIdoc } from './scan.ts';

export const idocCodec: EditypeCodec = {
  editype: 'idoc',
  tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult {
    return tokenizeIdoc(input, idocLayout(grammar.grammar));
  },
  write(tree: Node, grammar: CodecGrammar): WriteResult {
    const writer = new IdocWriter(idocLayout(grammar.grammar));
    const bytes = writer.write(tree);
    return { bytes, issues: writer.issues };
  },
  scanEnvelope: scanIdoc,
};
