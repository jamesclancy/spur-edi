import {
  buildTree,
  type CodecRegistry,
  type FieldValidator,
  type Issue,
  type Node,
  parseDocument,
} from '@spur/edi-core';
import { type DocumentPlan, withHeader } from './plan.ts';

export interface ParsedRange {
  readonly tree: Node;
  readonly issues: readonly Issue[];
}

// SPEC-Q-266
/** A trailer of one document whose count or reference is wrong: that document's own error. */
const isDocumentTrailer = (issue: Issue): boolean =>
  issue.kind !== undefined && (issue.recordId === 'UNT' || issue.recordId === 'SE');

/**
 * Parses one document (Q-218): only its records count against the node cap, and only its tree is
 * live.
 *
 * A document cut from an interchange is read behind the interchange's own header bytes. A bare
 * message would be read with the grammar's separators, and its `R` values with the grammar's
 * decimal mark, where a UNA may name another; and X12 separators exist only in the ISA. The
 * header's own record and envelope issues are taken out again, and positions count from the start
 * of the document.
 */
export function parseRange(
  bytes: Uint8Array,
  { range, header, grammar }: DocumentPlan,
  registry: CodecRegistry,
  validateFields: FieldValidator,
): ParsedRange {
  if (header === undefined) {
    const input = bytes.subarray(range.start, range.end);
    return parseDocument(input, grammar, { registry, validateFields });
  }
  const skip = header.end - header.start;
  const tokens = registry
    .get(grammar.grammar.editype)
    .tokenize(withHeader(bytes, header, range), grammar);
  const built = buildTree(
    grammar,
    (function* () {
      // The header is one segment (UNB or ISA; a UNA is not counted).
      for (const { segment = 1, offset = 0, ...token } of tokens.records) {
        if (offset >= skip) yield { ...token, segment: segment - 1, offset: offset - skip };
      }
    })(),
  );
  const own = tokens.issues
    .filter((i) => i.code !== 'ENVELOPE_INVALID' || isDocumentTrailer(i))
    .map((issue) => ({
      ...issue,
      ...(issue.segment === undefined ? {} : { segment: issue.segment - 1 }),
      ...(issue.offset === undefined ? {} : { offset: issue.offset - skip }),
    }));
  const invalid = validateFields(built.tree, grammar, {
    mode: 'parse',
    positions: built.positions,
  });
  return { tree: built.tree, issues: [...own, ...built.issues, ...invalid] };
}
