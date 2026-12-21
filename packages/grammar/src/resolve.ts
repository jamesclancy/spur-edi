// Overlay resolution (REQ-GRM-002, REQ-GRM-017): a grammar ref becomes one effective base grammar,
// with the layer each documentation property came from. Pure: grammars come from an injected
// source, never from I/O (REQ-CON-002).
import { type Editype, SpurError } from '@spur/domain';
import { canonicalJson } from './checksum.ts';
import type {
  Documentation,
  Field,
  GrammarDocument,
  GrammarRef,
  RecordDef,
  StructureNode,
  SubField,
  Syntax,
} from './types.ts';
import { validateGrammar } from './validate.ts';

/** Documentation properties (section 9 "Documentation in grammars"). */
export const DOC_KEYS = [
  'title',
  'description',
  'usage',
  'example',
  'notes',
  'seeAlso',
  'deprecated',
] as const;
export type DocKey = (typeof DOC_KEYS)[number];

/**
 * Looks a grammar up. Without `version`, returns the highest version it holds. Returns
 * `undefined` when it has none.
 */
export type GrammarSource = (
  editype: Editype,
  messageType: string,
  version?: number,
) => GrammarDocument | undefined;

/** Layer id of a grammar, `editype/messageType@version`. */
export type LayerId = string;

/**
 * Where each documentation property of the effective grammar came from (REQ-GRM-017), by node:
 * `grammar`, `record:BGM`, `field:BGM/1004`, `field:BGM/C002.1001`, and `structure:SG2/NAD`
 * (structure steps, with `[n]` from the second sibling of the same name).
 */
export type DocProvenance = ReadonlyMap<string, Readonly<Partial<Record<DocKey, LayerId>>>>;

export interface ResolvedGrammar {
  /** The effective grammar: a base grammar (`extends: null`) with the top layer's identity. */
  readonly grammar: GrammarDocument;
  /** Layer ids, base first, the requested grammar last. */
  readonly layers: readonly LayerId[];
  readonly provenance: DocProvenance;
}

/** Overlay chains deeper than this are rejected; real chains have two or three layers. */
export const MAX_OVERLAY_DEPTH = 32;

const REF = /^([a-z0-9]+)\/([A-Za-z0-9][A-Za-z0-9_.-]*)(?:@([1-9][0-9]*))?$/;

interface RefParts {
  editype: Editype;
  messageType: string;
  version?: number;
}

const refText = (r: RefParts): string =>
  `${r.editype}/${r.messageType}${r.version === undefined ? '' : `@${r.version}`}`;

const layerId = (doc: GrammarDocument): LayerId =>
  `${doc.editype}/${doc.messageType}@${doc.version}`;

const invalid = (message: string, ref: string): SpurError =>
  new SpurError('GRAMMAR_INVALID', message, { details: { ref } });

function parseRef(ref: GrammarRef): RefParts {
  if (typeof ref !== 'string') return ref;
  const m = REF.exec(ref);
  if (m === null) throw invalid(`Grammar ref "${ref}" is malformed`, ref);
  return {
    editype: m[1] as Editype,
    messageType: m[2] as string,
    ...(m[3] === undefined ? {} : { version: Number(m[3]) }),
  };
}

const clone = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** Builds a source over a list of grammars; a versionless lookup picks the highest version. */
export function grammarSource(docs: readonly GrammarDocument[]): GrammarSource {
  return (editype, messageType, version) => {
    let best: GrammarDocument | undefined;
    for (const doc of docs) {
      if (doc.editype !== editype || doc.messageType !== messageType) continue;
      if (version !== undefined ? doc.version === version : doc.version > (best?.version ?? 0)) {
        best = doc;
      }
    }
    return best;
  };
}

function fetchLayer(ref: RefParts, source: GrammarSource, from: string): GrammarDocument {
  const doc = source(ref.editype, ref.messageType, ref.version);
  const text = refText(ref);
  if (doc === undefined) throw invalid(`Grammar ${text} not found${from}`, text);
  if (
    doc.editype !== ref.editype ||
    doc.messageType !== ref.messageType ||
    (ref.version !== undefined && doc.version !== ref.version)
  ) {
    throw invalid(`Grammar source returned ${layerId(doc)} for ${text}`, text);
  }
  return doc;
}

/** Collects the chain, requested grammar first, and checks cycles, missing bases and depth. */
function chain(ref: GrammarRef, source: GrammarSource): GrammarDocument[] {
  const docs = [fetchLayer(parseRef(ref), source, '')];
  const seen = new Set([layerId(docs[0] as GrammarDocument)]);
  for (let doc = docs[0] as GrammarDocument; doc.extends != null; ) {
    const base = parseRef(doc.extends);
    const id = layerId(doc);
    if (base.editype !== doc.editype) {
      throw invalid(`Grammar ${id} extends ${refText(base)} of another editype`, refText(base));
    }
    doc = fetchLayer(base, source, ` (extended by ${id})`);
    if (seen.has(layerId(doc))) {
      throw invalid(`Grammar overlay cycle through ${layerId(doc)}`, layerId(doc));
    }
    if (docs.length >= MAX_OVERLAY_DEPTH) {
      throw invalid(`Grammar overlay chain is deeper than ${MAX_OVERLAY_DEPTH}`, layerId(doc));
    }
    seen.add(layerId(doc));
    docs.push(doc);
  }
  return docs.reverse();
}

type Prov = Map<string, Partial<Record<DocKey, LayerId>>>;

function setDocs(prov: Prov, key: string, node: Documentation, layer: LayerId): void {
  const entry = prov.get(key) ?? {};
  for (const k of DOC_KEYS) if (node[k] !== undefined) entry[k] = layer;
  if (Object.keys(entry).length > 0) prov.set(key, entry);
}

function dropKeys(prov: Prov, drop: (key: string) => boolean): void {
  for (const key of [...prov.keys()]) if (drop(key)) prov.delete(key);
}

function markStructure(prov: Prov, nodes: readonly StructureNode[], at: string, layer: LayerId) {
  const seen = new Map<string, number>();
  for (const node of nodes) {
    const name = node.group ?? (node.record as string);
    const n = (seen.get(name) ?? 0) + 1;
    seen.set(name, n);
    const key = `${at}${at.endsWith(':') ? '' : '/'}${name}${n > 1 ? `[${n}]` : ''}`;
    setDocs(prov, key, node, layer);
    if (node.children !== undefined) markStructure(prov, node.children, key, layer);
  }
}

function markRecord(prov: Prov, id: string, record: RecordDef, layer: LayerId): void {
  setDocs(prov, `record:${id}`, record, layer);
  for (const field of record.fields ?? []) {
    setDocs(prov, `field:${id}/${field.id}`, field, layer);
    for (const sub of field.composite ?? []) {
      setDocs(prov, `field:${id}/${field.id}.${sub.id}`, sub, layer);
    }
  }
}

function withoutDocs(node: Field | SubField): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...node };
  for (const k of DOC_KEYS) delete copy[k];
  if ('composite' in node && node.composite !== undefined) {
    copy.composite = node.composite.map(withoutDocs);
  }
  return copy;
}

/**
 * SPEC-Q-110: the schema requires `type` on every overlay field, so documentation for a field
 * is written by restating the base record's fields. An overlay record whose fields equal the
 * base fields one to one (same ids, same order, same non-documentation properties) touches no
 * structure: its documentation merges onto the base fields. Any other `fields` replaces.
 */
function docsOnly(over: readonly Field[], base: readonly Field[]): boolean {
  return (
    over.length === base.length &&
    over.every(
      (f, i) => canonicalJson(withoutDocs(f)) === canonicalJson(withoutDocs(base[i] as Field)),
    )
  );
}

/**
 * Copies `from`'s documentation onto `target`. A property is credited to `layer` only when its
 * value changes, so restating a base value keeps the base as its origin (REQ-GRM-017).
 */
function mergeDocs(
  target: Documentation,
  from: Documentation,
  prov: Prov,
  key: string,
  layer: LayerId,
): void {
  const entry = prov.get(key) ?? {};
  for (const k of DOC_KEYS) {
    if (from[k] === undefined || canonicalJson(from[k]) === canonicalJson(target[k])) continue;
    (target as Record<string, unknown>)[k] = clone(from[k]);
    entry[k] = layer;
  }
  if (Object.keys(entry).length > 0) prov.set(key, entry);
}

function mergeRecord(
  base: RecordDef | undefined,
  over: RecordDef,
  id: string,
  prov: Prov,
  layer: LayerId,
): RecordDef {
  const fields = over.fields;
  if (base === undefined || (fields !== undefined && !docsOnly(fields, base.fields ?? []))) {
    dropKeys(prov, (k) => k === `record:${id}` || k.startsWith(`field:${id}/`));
    markRecord(prov, id, over, layer);
    return clone(over);
  }
  const merged = clone(base);
  mergeDocs(merged, over, prov, `record:${id}`, layer);
  if (over.recordId !== undefined) merged.recordId = over.recordId;
  (fields ?? []).forEach((field, i) => {
    const target = (merged.fields as Field[])[i] as Field;
    mergeDocs(target, field, prov, `field:${id}/${field.id}`, layer);
    (field.composite ?? []).forEach((sub, j) => {
      const key = `field:${id}/${field.id}.${sub.id}`;
      mergeDocs((target.composite as SubField[])[j] as SubField, sub, prov, key, layer);
    });
  });
  return merged;
}

function mergeSyntax(base: Syntax, over: Syntax): Syntax {
  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(over)) {
    const current = merged[key];
    // Q-034: nested objects (separators, strictness, recordId, namespaces) merge key by key.
    merged[key] = isObject(value) && isObject(current) ? { ...current, ...value } : value;
  }
  return clone(merged) as Syntax;
}

function applyOverlay(doc: GrammarDocument, over: GrammarDocument, prov: Prov): void {
  const layer = layerId(over);
  mergeDocs(doc, over, prov, 'grammar', layer);
  if (over.syntax !== undefined) doc.syntax = mergeSyntax(doc.syntax ?? {}, over.syntax);
  if (over.envelope !== undefined) doc.envelope = clone(over.envelope);
  if (over.structure !== undefined) {
    doc.structure = clone(over.structure);
    dropKeys(prov, (k) => k.startsWith('structure:'));
    markStructure(prov, over.structure, 'structure:', layer);
  }
  const records = doc.records ?? {};
  for (const [id, record] of Object.entries(over.records ?? {})) {
    records[id] = mergeRecord(records[id], record, id, prov, layer);
  }
  doc.records = records;
}

/**
 * Resolves `ref` against `source` into one effective grammar (REQ-GRM-002): syntax merges key by
 * key (nested objects too), `envelope` and `structure` replace whole, records replace by id, and
 * documentation-only overlay records merge their documentation (Q-034, SPEC-Q-110). The result
 * carries the top layer's editype, message type and version, has `extends: null`, and passes
 * `validateGrammar`. Throws SpurError GRAMMAR_INVALID for a malformed ref, a missing base, a cycle
 * or an invalid result.
 */
export function resolveGrammar(ref: GrammarRef, source: GrammarSource): ResolvedGrammar {
  const [base, ...overlays] = chain(ref, source);
  const baseDoc = base as GrammarDocument;
  const prov: Prov = new Map();
  const doc = clone(baseDoc);
  const baseLayer = layerId(baseDoc);
  setDocs(prov, 'grammar', doc, baseLayer);
  markStructure(prov, doc.structure ?? [], 'structure:', baseLayer);
  for (const [id, record] of Object.entries(doc.records ?? {})) {
    markRecord(prov, id, record, baseLayer);
  }
  for (const over of overlays) applyOverlay(doc, over, prov);
  const top = overlays.at(-1) ?? baseDoc;
  const grammar = validateGrammar({
    ...doc,
    editype: top.editype,
    messageType: top.messageType,
    version: top.version,
    extends: null,
  });
  return { grammar, layers: [baseDoc, ...overlays].map(layerId), provenance: prov };
}
