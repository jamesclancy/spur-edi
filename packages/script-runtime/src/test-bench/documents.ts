import {
  type CodecRegistry,
  type FieldValidator,
  type Issue,
  type Node,
  parseDocument,
  type RecordToken,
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
  // SPEC-Q-249: split at the document start only when the grammar's structure begins documents
  // there (EDIFACT messages at UNH). A grammar whose structure holds the whole interchange (the X12
  // sample: ISA, then groups holding ST..SE) reads the file as one document.
  if (start !== undefined && startsDocuments(grammar, start)) {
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

/** True when `start` is a top-level record of the grammar's structure. */
function startsDocuments(grammar: EffectiveGrammar, start: string): boolean {
  return (grammar.grammar.structure ?? []).some(
    (node) => 'record' in node && node.record === start,
  );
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

const WS = new Set([0x20, 0x09, 0x0a, 0x0d]);
const BOM = [0xef, 0xbb, 0xbf];

/**
 * The byte ranges of the elements of a top-level JSON array, or null when the file is not one.
 * Only nesting and strings are tracked; each element is then parsed by the JSON codec, which
 * reports any syntax error in it. A malformed array returns null so the codec reports it whole.
 */
export function jsonArrayElements(bytes: Uint8Array): Uint8Array[] | null {
  let i = BOM.every((b, k) => bytes[k] === b) ? BOM.length : 0;
  while (i < bytes.length && WS.has(bytes[i] as number)) i += 1;
  if (bytes[i] !== 0x5b) return null; // [
  const elements: Uint8Array[] = [];
  let depth = 0;
  let from = i + 1;
  let inString = false;
  let content = false;
  for (i += 1; i < bytes.length; i += 1) {
    const b = bytes[i] as number;
    if (inString) {
      if (b === 0x5c)
        i += 1; // backslash escapes the next byte
      else if (b === 0x22) inString = false;
      continue;
    }
    if (b === 0x22) {
      inString = true;
      content = true;
    } else if (b === 0x7b || b === 0x5b) {
      depth += 1;
      content = true;
    } else if (b === 0x7d || b === 0x5d) {
      if (depth === 0) {
        if (b !== 0x5d) return null;
        if (content) elements.push(bytes.subarray(from, i));
        else if (elements.length > 0) return null; // a trailing comma
        for (i += 1; i < bytes.length; i += 1) if (!WS.has(bytes[i] as number)) return null;
        return elements;
      }
      depth -= 1;
    } else if (b === 0x2c && depth === 0) {
      if (!content) return null;
      elements.push(bytes.subarray(from, i));
      from = i + 1;
      content = false;
    } else if (!WS.has(b)) {
      content = true;
    }
  }
  return null;
}
