// The codec contract (REQ-GRM-014, Q-003): codecs only tokenize and write; the structure engine
// is shared. Every type here is plain data (bytes, strings, numbers, JSON-shaped objects), so a
// codec written in another language can sit behind a thin wrapper (decision D-01).
import { SpurError } from '@spur/domain';
import type { EffectiveGrammar, GrammarDocument } from '@spur/grammar';
import type { Issue } from './issues/index.ts';
import { buildTree, type RecordToken, type SourcePositions } from './structure/tree-builder.ts';
import type { Node } from './tree/types.ts';

/** What a codec sees of the effective grammar: the JSON document and its checksum. */
export interface CodecGrammar {
  /** SHA-256 of the effective grammar; a foreign codec may cache its own form by it. */
  readonly checksum: string;
  readonly grammar: GrammarDocument;
}

/** Half-open byte range `[start, end)` in the input. */
export interface ByteRange {
  readonly start: number;
  readonly end: number;
}

/** One document (EDIFACT message, X12 transaction set) inside an interchange. */
export interface DocumentBoundary {
  readonly range: ByteRange;
  /** Message type as the envelope names it, for example `ORDERS`. */
  readonly messageType?: string;
  /** Document control reference (UNH 0062, ST02). */
  readonly reference?: string;
  /** Index into `InterchangeInfo.groups` when the document sits in a functional group. */
  readonly group?: number;
}

/** A functional group (UNG/UNE, GS/GE). */
export interface FunctionalGroupInfo {
  readonly range: ByteRange;
  readonly header: RecordToken;
  readonly trailer?: RecordToken;
}

/** Interchange and envelope information of an EDI input (EDIFACT, X12). */
export interface InterchangeInfo {
  readonly range: ByteRange;
  /** UNB or ISA, as a record token. */
  readonly header: RecordToken;
  /** UNZ or IEA. */
  readonly trailer?: RecordToken;
  readonly groups: readonly FunctionalGroupInfo[];
  readonly documents: readonly DocumentBoundary[];
}

export interface TokenizeResult {
  /**
   * The document's records in input order, envelope records excluded. May be lazy so codecs can
   * stream (REQ-GRM-005); `issues` is complete once it has been iterated.
   */
  readonly records: Iterable<RecordToken>;
  /** EDI editypes: the interchanges found, with document boundaries as byte ranges. */
  readonly interchanges?: readonly InterchangeInfo[];
  /** Tokenizer issues, such as `PARSE_SYNTAX`. */
  readonly issues: Issue[];
}

export interface WriteResult {
  readonly bytes: Uint8Array;
  readonly issues: readonly Issue[];
}

/** A codec for one editype (REQ-GRM-014). */
export interface EditypeCodec {
  /** The editype served, for example `edifact`. */
  readonly editype: string;
  /** Splits bytes into record tokens using the effective grammar's syntax. */
  tokenize(input: Uint8Array, grammar: CodecGrammar): TokenizeResult;
  /** Writes a tree as bytes. */
  write(tree: Node, grammar: CodecGrammar): WriteResult;
  /** Optional cheap pass that finds interchanges and document boundaries only (WP-113). */
  scanEnvelope?(input: Uint8Array): readonly InterchangeInfo[];
}

/** Codecs by editype. */
export class CodecRegistry {
  readonly #codecs = new Map<string, EditypeCodec>();

  /** Registers `codec`; a second codec for the same editype replaces the first. */
  register(codec: EditypeCodec): this {
    this.#codecs.set(codec.editype, codec);
    return this;
  }

  has(editype: string): boolean {
    return this.#codecs.has(editype);
  }

  /** The codec for `editype`; SpurError CONFIG_INVALID when none is registered. */
  get(editype: string): EditypeCodec {
    const codec = this.#codecs.get(editype);
    if (codec === undefined) {
      throw new SpurError('CONFIG_INVALID', `No codec is registered for editype ${editype}`, {
        details: { editype },
      });
    }
    return codec;
  }
}

/** What a field validator knows besides the tree: why it runs and where records came from. */
export interface FieldValidationContext {
  /** `parse` for trees built from input, `serialize` for output trees about to be written. */
  readonly mode: 'parse' | 'serialize';
  /** Source positions of the parsed records (parse mode only). */
  readonly positions?: SourcePositions;
}

/** Field-level validation run on every tree; `createFieldValidator` builds the WP-110 one. */
export type FieldValidator = (
  tree: Node,
  grammar: EffectiveGrammar,
  context?: FieldValidationContext,
) => readonly Issue[];

export interface CodecOptions {
  registry: CodecRegistry;
  /** Codec to use; defaults to the grammar's editype. */
  editype?: string;
  validateFields?: FieldValidator;
}

export interface ParsedDocument {
  readonly tree: Node;
  readonly issues: Issue[];
  readonly interchanges?: readonly InterchangeInfo[];
}

/** Tokenizes `input` with the grammar's codec and builds the tree (REQ-GRM-014). */
export function parseDocument(
  input: Uint8Array,
  grammar: EffectiveGrammar,
  options: CodecOptions,
): ParsedDocument {
  const codec = options.registry.get(options.editype ?? grammar.grammar.editype);
  const tokens = codec.tokenize(input, grammar);
  const built = buildTree(grammar, tokens.records);
  const issues = [...tokens.issues, ...built.issues];
  if (options.validateFields !== undefined) {
    issues.push(
      ...options.validateFields(built.tree, grammar, { mode: 'parse', positions: built.positions }),
    );
  }
  return {
    tree: built.tree,
    issues,
    ...(tokens.interchanges === undefined ? {} : { interchanges: tokens.interchanges }),
  };
}

/** Validates `tree` (when a validator is given) and writes it with the grammar's codec. */
export function serializeDocument(
  tree: Node,
  grammar: EffectiveGrammar,
  options: CodecOptions,
): WriteResult {
  const codec = options.registry.get(options.editype ?? grammar.grammar.editype);
  const issues = [...(options.validateFields?.(tree, grammar, { mode: 'serialize' }) ?? [])];
  const written = codec.write(tree, grammar);
  return { bytes: written.bytes, issues: [...issues, ...written.issues] };
}
