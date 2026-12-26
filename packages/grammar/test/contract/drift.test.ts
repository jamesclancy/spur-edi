// Schema-to-types drift check (WP-006 AC9). Each key list below is checked twice: tsc proves
// it equals the keys of the TypeScript type, and the test proves it equals the schema's
// properties. A property added to one side only fails typecheck or test:contract.
import { X12_VERSIONS } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import {
  type CompositeField,
  type Documentation,
  type Editype,
  type Envelope,
  type EnvelopeKind,
  FIELD_TYPES,
  type GrammarDocument,
  type GrammarRefObject,
  type GroupNode,
  grammarSchema,
  type RecordDef,
  type RecordNode,
  type Separators,
  type SimpleField,
  type Strictness,
  type SubField,
  type Syntax,
  USAGES,
  type X12Version,
} from '../../src/index.ts';

type Keys<T> = Exclude<keyof T, never>;
type Exact<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
const keys =
  <T>() =>
  <const K extends readonly Keys<T>[]>(
    list: K & (Exact<K[number], Keys<T>> extends true ? unknown : 'missing keys'),
  ): K =>
    list;

type Json = Record<string, unknown>;
const defs = grammarSchema.$defs as Record<string, Json>;
const props = (schema: unknown): string[] =>
  Object.keys(((schema as Json).properties ?? {}) as Json).sort();
const sorted = (list: readonly string[]): string[] => [...list].sort();

const DOCS = keys<Documentation>()([
  'title',
  'description',
  'usage',
  'example',
  'notes',
  'seeAlso',
  'deprecated',
]);
const FIELD_COMMON = [
  'id',
  'name',
  'req',
  'min',
  'max',
  'decimals',
  'format',
  'codes',
  'repeat',
  'start',
  'length',
  'pad',
  'align',
  ...DOCS,
] as const;

describe('schema-to-types drift', () => {
  it('REQ-GRM-001 GrammarDocument matches the top-level properties', () => {
    const list = keys<GrammarDocument>()([
      'grammar',
      'editype',
      'messageType',
      'version',
      'extends',
      'syntax',
      'envelope',
      'structure',
      'records',
      'title',
      'description',
      'usage',
      'example',
      'notes',
      'seeAlso',
      'deprecated',
    ]);
    expect(props(grammarSchema)).toEqual(sorted(list));
  });

  it('REQ-GRM-001 Syntax, Separators, Strictness and Envelope match', () => {
    const syntax = keys<Syntax>()([
      'charset',
      'separators',
      'decimalMark',
      'strictness',
      'recordIdColumn',
      'header',
      'quote',
      'delimiter',
      'recordId',
      'root',
      'namespaces',
      'transactionSetId',
      'x12Version',
      'sheet',
      'template',
    ]);
    const separators = keys<Separators>()([
      'segment',
      'element',
      'component',
      'repetition',
      'release',
      'tag',
    ]);
    const strictness = keys<Strictness>()(['unknownRecord', 'length', 'mandatory', 'codes']);
    const envelope = keys<Envelope>()(['kind', 'documentStart', 'documentEnd']);
    const syntaxProps = (defs.syntax as { properties: Json }).properties;
    expect(props(defs.syntax)).toEqual(sorted(syntax));
    expect(props(syntaxProps.separators)).toEqual(sorted(separators));
    expect(props(syntaxProps.strictness)).toEqual(sorted(strictness));
    expect(props(defs.envelope)).toEqual(sorted(envelope));
  });

  it('REQ-GRM-001 structure nodes, records and fields match', () => {
    const recordNode = keys<RecordNode>()(['record', 'min', 'max', 'group', 'children', ...DOCS]);
    const groupNode = keys<GroupNode>()(['group', 'min', 'max', 'children', 'record', ...DOCS]);
    const record = keys<RecordDef>()(['fields', 'recordId', ...DOCS]);
    const simple = keys<SimpleField>()([...FIELD_COMMON, 'type', 'composite']);
    const composite = keys<CompositeField>()([...FIELD_COMMON, 'type', 'composite']);
    const sub = keys<SubField>()([...FIELD_COMMON, 'type']);
    const ref = keys<GrammarRefObject>()(['editype', 'messageType', 'version']);
    expect(props(defs.structureNode)).toEqual(sorted(recordNode));
    expect(props(defs.structureNode)).toEqual(sorted(groupNode));
    expect(props(defs.record)).toEqual(sorted(record));
    expect(props(defs.field)).toEqual(sorted(simple));
    expect(props(defs.field)).toEqual(sorted(composite));
    expect(props(defs.subField)).toEqual(sorted(sub));
    expect(props(defs.grammarRefObject)).toEqual(sorted(ref));
  });

  it('REQ-GRM-001 CR-043 enums match', () => {
    const editypes: Record<Editype, true> = {
      edifact: true,
      x12: true,
      xml: true,
      json: true,
      csv: true,
      fixed: true,
      raw: true,
      idoc: true,
      tradacoms: true,
      xlsx: true,
      template: true,
    };
    expect((defs.editype as { enum: string[] }).enum).toEqual(Object.keys(editypes));
    // CR-043: the envelope kinds.
    const kinds: Record<EnvelopeKind, true> = {
      edifact: true,
      x12: true,
      tradacoms: true,
      idoc: true,
    };
    const envelopeProps = (defs.envelope as { properties: Record<string, { enum: string[] }> })
      .properties;
    expect(envelopeProps.kind?.enum).toEqual(Object.keys(kinds));
    expect((defs.fieldType as { enum: string[] }).enum).toEqual([...FIELD_TYPES]);
    expect((defs.usage as { enum: string[] }).enum).toEqual([...USAGES]);
    // CR-028: the grammar's X12 versions are the ones the envelope settings know.
    const versions: Record<X12Version, true> = { '00401': true, '00501': true };
    const syntaxProps = (defs.syntax as { properties: Record<string, { enum: string[] }> })
      .properties;
    expect(syntaxProps.x12Version?.enum).toEqual(Object.keys(versions));
    expect([...X12_VERSIONS]).toEqual(Object.keys(versions));
  });
});
