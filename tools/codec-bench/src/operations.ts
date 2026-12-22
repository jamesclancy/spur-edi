// The measured operations (WP-113): what one child process runs on one input, in-process. Each
// operation reads or writes the whole input and reports how much work it did, so the runner can
// turn times into MB per second and documents per second.
import {
  type CodecRegistry,
  createCodecRegistry,
  edifactHeaderFrom,
  type Issue,
  type Node,
  parseDocument,
  serializeDocument,
  streamEdifactInterchange,
  writeEdifactInterchange,
} from '@spur/edi-core';
import type { EffectiveGrammar } from '@spur/grammar';
import type { Codec, Operation } from './schema.ts';

/** Records between two memory samples. */
const SAMPLE_EVERY = 4096;

export interface OperationOutcome {
  /** Bytes read, or written for `serialize`. */
  readonly bytes: number;
  readonly documents: number | null;
  readonly records: number | null;
  readonly issues: number;
  readonly complete: boolean;
}

/** Messages the codecs use when they stop reading at the tree contract's node bound. */
const STOPPED = /not read|not kept/;

/** False when an issue says the codec stopped reading early. */
export const isComplete = (issues: readonly Issue[]): boolean =>
  !issues.some((i) => i.severity === 'error' && STOPPED.test(i.message));

/** Trees parsed once before `serialize` is measured. */
export interface Prepared {
  readonly trees: readonly Node[];
  /** EDIFACT messages or X12 transaction sets in the trees; 1 for the single-document codecs. */
  readonly documents: number;
  readonly header?: ReturnType<typeof edifactHeaderFrom>;
}

let registry: CodecRegistry | undefined;
const codecs = (): CodecRegistry => {
  registry ??= createCodecRegistry();
  return registry;
};

function tokenize(codec: Codec, input: Uint8Array, grammar: EffectiveGrammar, sample: () => void) {
  const result = codecs().get(codec).tokenize(input, grammar);
  let records = 0;
  for (const _ of result.records) {
    if (++records % SAMPLE_EVERY === 0) sample();
  }
  const documents =
    result.interchanges === undefined
      ? 1
      : result.interchanges.reduce((n, ic) => n + ic.documents.length, 0);
  return {
    bytes: input.length,
    documents,
    records,
    issues: result.issues.length,
    complete: isComplete(result.issues),
  };
}

/** Message trees of an EDIFACT interchange, one at a time; `keep` receives each. */
function parseEdifact(
  input: Uint8Array,
  grammar: EffectiveGrammar,
  sample: () => void,
  keep?: (tree: Node) => void,
) {
  const stream = streamEdifactInterchange(input, grammar);
  let documents = 0;
  let issues = 0;
  for (const doc of stream.documents) {
    documents++;
    issues += doc.issues.length;
    keep?.(doc.tree);
    if (documents % 64 === 0) sample();
  }
  return { stream, documents, issues: issues + stream.issues.length };
}

function parse(codec: Codec, input: Uint8Array, grammar: EffectiveGrammar, sample: () => void) {
  if (codec === 'edifact') {
    const { stream, documents, issues } = parseEdifact(input, grammar, sample);
    return {
      bytes: input.length,
      documents,
      records: null,
      issues,
      complete: isComplete(stream.issues),
    };
  }
  const parsed = parseDocument(input, grammar, { registry: codecs() });
  sample();
  const documents = parsed.interchanges?.reduce((n, ic) => n + ic.documents.length, 0) ?? 1;
  return {
    bytes: input.length,
    documents,
    records: null,
    issues: parsed.issues.length,
    complete: isComplete(parsed.issues),
  };
}

/** Parses `input` into the trees `serialize` writes; not measured. */
export function prepare(codec: Codec, input: Uint8Array, grammar: EffectiveGrammar): Prepared {
  if (codec === 'edifact') {
    const trees: Node[] = [];
    const { stream } = parseEdifact(
      input,
      grammar,
      () => {},
      (tree) => trees.push(tree),
    );
    const [interchange] = stream.interchanges;
    if (interchange === undefined) throw new Error('The EDIFACT input has no interchange');
    return { trees, documents: trees.length, header: edifactHeaderFrom(interchange) };
  }
  const parsed = parseDocument(input, grammar, { registry: codecs() });
  const documents = parsed.interchanges?.reduce((n, ic) => n + ic.documents.length, 0) ?? 1;
  return { trees: [parsed.tree], documents };
}

function serialize(codec: Codec, prepared: Prepared, grammar: EffectiveGrammar) {
  if (codec === 'edifact') {
    const written = writeEdifactInterchange(
      prepared.trees.map((tree) => ({ tree, grammar })),
      prepared.header as NonNullable<Prepared['header']>,
    );
    return {
      bytes: written.bytes.length,
      documents: prepared.documents,
      records: null,
      issues: written.issues.length,
      complete: true,
    };
  }
  const [tree] = prepared.trees as [Node];
  const written = serializeDocument(tree, grammar, { registry: codecs() });
  return {
    bytes: written.bytes.length,
    documents: prepared.documents,
    records: null,
    issues: written.issues.length,
    complete: true,
  };
}

function scan(codec: Codec, input: Uint8Array) {
  const scanEnvelope = codecs().get(codec).scanEnvelope;
  if (scanEnvelope === undefined) throw new Error(`The ${codec} codec has no envelope scan`);
  const interchanges = scanEnvelope(input);
  const documents = interchanges.reduce((n, ic) => n + ic.documents.length, 0);
  return { bytes: input.length, documents, records: null, issues: 0, complete: true };
}

export interface OperationInput {
  readonly codec: Codec;
  readonly operation: Operation;
  readonly grammar: EffectiveGrammar;
  readonly input: Uint8Array;
  /** Trees for `serialize`, from `prepare`. */
  readonly prepared?: Prepared;
  /** Called every few thousand records or documents to sample memory. */
  readonly sample?: () => void;
}

/** Runs one operation once. */
export function runOperation(o: OperationInput): OperationOutcome {
  const sample = o.sample ?? (() => {});
  switch (o.operation) {
    case 'tokenize':
      return tokenize(o.codec, o.input, o.grammar, sample);
    case 'parse':
      return parse(o.codec, o.input, o.grammar, sample);
    case 'serialize':
      return serialize(o.codec, o.prepared ?? prepare(o.codec, o.input, o.grammar), o.grammar);
    case 'scan':
      return scan(o.codec, o.input);
  }
}
