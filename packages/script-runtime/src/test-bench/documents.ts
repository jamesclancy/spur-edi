import {
  type CodecRegistry,
  type FieldValidator,
  type Issue,
  jsonArrayRanges,
  type Node,
  parseDocument,
  type RecordToken,
  splitsAtDocumentStart,
  TreeBuilder,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';

// Splits a file into its documents the way its editype holds several (Q-227 point 2): EDI
// interchanges by the grammar's `documentStart` record (UNH, ST), a JSON file by the elements of a
// top-level array. Every other file is one document.

export interface ParsedDocuments {
  trees: Node[];
  issues: Issue[];
}

export interface ParseDocumentsOptions {
  registry: CodecRegistry;
  validateFields?: FieldValidator;
}

/** The documents of `bytes` under `grammar`, with every parse and validation issue. */
export function parseDocuments(
  bytes: Uint8Array,
  grammar: EffectiveGrammar,
  options: ParseDocumentsOptions,
): ParsedDocuments {
  const editype = grammar.grammar.editype;
  const start = grammar.grammar.envelope?.documentStart;
  // Q-249: the parse stage splits by the same rule.
  if (start !== undefined && splitsAtDocumentStart(grammar)) {
    return parseEnvelope(bytes, grammar, start, options);
  }
  if (editype === 'json') {
    const elements = jsonArrayElements(bytes);
    if (elements !== null) {
      const trees: Node[] = [];
      const issues: Issue[] = [];
      for (const element of elements) {
        const one = parseDocument(element, grammar, options);
        trees.push(one.tree);
        issues.push(...one.issues);
      }
      return { trees, issues };
    }
  }
  const one = parseDocument(bytes, grammar, options);
  return { trees: [one.tree], issues: one.issues };
}

function parseEnvelope(
  bytes: Uint8Array,
  grammar: EffectiveGrammar,
  start: string,
  options: ParseDocumentsOptions,
): ParsedDocuments {
  const tokens = options.registry.get(grammar.grammar.editype).tokenize(bytes, grammar);
  const trees: Node[] = [];
  const issues: Issue[] = [];
  let builder: TreeBuilder | undefined;
  const finish = (b: TreeBuilder) => {
    const built = b.finish();
    trees.push(built.tree);
    issues.push(...built.issues);
    if (options.validateFields !== undefined) {
      issues.push(
        ...options.validateFields(built.tree, grammar, {
          mode: 'parse',
          positions: built.positions,
        }),
      );
    }
  };
  for (const record of tokens.records as Iterable<RecordToken>) {
    if (record.id === start || builder === undefined) {
      if (builder !== undefined) finish(builder);
      builder = new TreeBuilder(grammar);
    }
    builder.push(record);
  }
  if (builder !== undefined) finish(builder);
  // The tokenizer's issues are complete once its records have been read.
  return { trees, issues: [...tokens.issues, ...issues] };
}

/**
 * The bytes of each element of a top-level JSON array, or null when the file is not one
 * (`jsonArrayRanges`).
 */
export function jsonArrayElements(bytes: Uint8Array): Uint8Array[] | null {
  return jsonArrayRanges(bytes)?.map(({ start, end }) => bytes.subarray(start, end)) ?? null;
}
