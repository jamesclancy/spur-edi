import { describe, expectTypeOf, it } from 'vitest';
import type {
  CompositeField,
  Field,
  GrammarDocument,
  RecordDef,
  SimpleField,
  StructureNode,
} from '../src/index.ts';
import { validateGrammar } from '../src/index.ts';
import { validGrammars } from './fixtures/valid/grammars.ts';

describe('grammar types', () => {
  it('REQ-GRM-001 types every valid fixture as GrammarDocument', () => {
    expectTypeOf(validGrammars).toEqualTypeOf<Record<string, GrammarDocument>>();
    expectTypeOf(validateGrammar).returns.toEqualTypeOf<GrammarDocument>();
  });

  it('REQ-GRM-001 rejects at compile time what the schema rejects', () => {
    // @ts-expect-error a field cannot have both type and composite
    const both: Field = { id: 'x', type: 'AN', composite: [{ id: 'y', type: 'AN' }] };
    // @ts-expect-error composites nest one level only
    const nested: CompositeField = { id: 'x', composite: [{ id: 'y', composite: [] }] };
    // @ts-expect-error a structure node cannot be both record and group
    const node: StructureNode = { record: 'A', group: 'G', children: [] };
    // @ts-expect-error unknown field type
    const badType: SimpleField = { id: 'x', type: 'XX' };
    // @ts-expect-error unknown usage
    const badUsage: RecordDef = { usage: 'must' };
    const badVersion: GrammarDocument = {
      // @ts-expect-error grammar format version is 1
      grammar: 2,
      editype: 'csv',
      messageType: 'm',
      version: 1,
    };
    expectTypeOf([both, nested, node, badType, badUsage, badVersion]).toBeArray();
  });
});
