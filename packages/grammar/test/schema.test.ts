import { Ajv2020 } from 'ajv/dist/2020.js';
import { describe, expect, it } from 'vitest';
import { grammarSchema } from '../src/index.ts';

type Json = { [key: string]: unknown };
const defs = grammarSchema.$defs as Record<string, Json>;
const propsOf = (schema: Json): string[] => Object.keys((schema.properties ?? {}) as Json);
const enumOf = (name: string): unknown[] => (defs[name] as { enum: unknown[] }).enum;

const DOCS = ['title', 'description', 'usage', 'example', 'notes', 'seeAlso', 'deprecated'];

describe('grammar.v1.json', () => {
  it('REQ-GRM-001 is valid JSON Schema draft 2020-12', () => {
    const ajv = new Ajv2020({ strict: false });
    expect(grammarSchema.$schema).toBe('https://json-schema.org/draft/2020-12/schema');
    expect(ajv.validateSchema(grammarSchema)).toBe(true);
    expect(ajv.errors ?? null).toBeNull();
  });

  it('REQ-GRM-001 lists every section 9 top-level property', () => {
    expect(propsOf(grammarSchema as Json)).toEqual(
      expect.arrayContaining([
        'grammar',
        'editype',
        'messageType',
        'version',
        'extends',
        'syntax',
        'envelope',
        'structure',
        'records',
      ]),
    );
    expect(grammarSchema.properties.grammar.const).toBe(1);
    expect(grammarSchema.properties.version).toMatchObject({ type: 'integer', minimum: 1 });
  });

  it('REQ-GRM-001 CR-043 lists every section 9 syntax property and per-editype extra', () => {
    const syntax = defs.syntax as Json;
    expect(propsOf(syntax).sort()).toEqual(
      [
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
      ].sort(),
    );
    const props = syntax.properties as Record<string, Json>;
    expect(propsOf(props.separators as Json)).toEqual([
      'segment',
      'element',
      'component',
      'repetition',
      'release',
      'tag',
    ]);
    expect(propsOf(props.strictness as Json)).toEqual([
      'unknownRecord',
      'length',
      'mandatory',
      'codes',
    ]);
    expect(propsOf(props.recordId as Json)).toEqual(['start', 'length']);
    expect(enumOf('strictnessLevel')).toEqual(['error', 'warn']);
    expect(propsOf(defs.envelope as Json)).toEqual(['kind', 'documentStart', 'documentEnd']);
  });

  it('REQ-GRM-001 lists the section 9 structure node properties', () => {
    expect(propsOf(defs.structureNode as Json)).toEqual(
      expect.arrayContaining(['record', 'group', 'min', 'max', 'children']),
    );
  });

  it('REQ-GRM-001 lists every section 9 field property, field type and fixed extra', () => {
    const fieldProps = [
      'id',
      'name',
      'type',
      'req',
      'min',
      'max',
      'decimals',
      'format',
      'codes',
      'repeat',
      'composite',
      'start',
      'length',
      'pad',
      'align',
    ];
    expect(propsOf(defs.field as Json)).toEqual(expect.arrayContaining(fieldProps));
    expect(propsOf(defs.subField as Json)).toEqual(
      expect.arrayContaining(fieldProps.filter((p) => p !== 'composite')),
    );
    expect(enumOf('fieldType')).toEqual(['AN', 'A', 'N', 'R', 'ID', 'DT', 'TM', 'B']);
    expect(propsOf(defs.record as Json)).toEqual(expect.arrayContaining(['fields', 'recordId']));
  });

  it('REQ-GRM-015 allows the documentation properties on grammar, group, record, composite and field', () => {
    for (const node of [grammarSchema as Json, defs.structureNode, defs.record, defs.field]) {
      expect(propsOf(node as Json)).toEqual(expect.arrayContaining(DOCS));
    }
    expect(propsOf(defs.subField as Json)).toEqual(expect.arrayContaining(DOCS));
    expect(enumOf('usage')).toEqual(['required', 'recommended', 'optional', 'not-used']);
    expect(defs.description).toMatchObject({ type: 'string', maxLength: 4000 });
    expect(defs.deprecated).toMatchObject({ required: ['reason'] });
  });

  it('REQ-GRM-001 sets additionalProperties false on every object schema', () => {
    const open: string[] = [];
    const walk = (node: unknown, path: string): void => {
      if (Array.isArray(node)) {
        node.forEach((n, i) => {
          walk(n, `${path}/${i}`);
        });
        return;
      }
      if (typeof node !== 'object' || node === null) return;
      const schema = node as Json;
      const closedOrMap =
        schema.additionalProperties !== undefined && schema.additionalProperties !== true;
      if (schema.type === 'object' && !closedOrMap) open.push(path);
      for (const [key, value] of Object.entries(schema)) walk(value, `${path}/${key}`);
    };
    walk(grammarSchema, '');
    expect(open).toEqual([]);
  });
});
