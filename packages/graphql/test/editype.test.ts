// WP-701 AC3 (CR-043): GraphQL `Editype` carries the v1.1 editypes, upper case in GraphQL and
// lower case in @spur/domain, and the committed SDL has them.
import { EDITYPES } from '@spur/domain';
import { buildSchema, isEnumType } from 'graphql';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/schema/index.ts';
import { repoFile } from './helpers.ts';

const V11 = ['idoc', 'tradacoms', 'xlsx', 'template'] as const;

describe('Editype enum (CR-043)', () => {
  const type = schema.getType('Editype');
  if (!isEnumType(type)) throw new Error('Editype is not an enum');

  it('section-13 CR-043 the domain vocabulary has the four v1.1 editypes', () => {
    expect(EDITYPES).toEqual(expect.arrayContaining([...V11]));
    expect(EDITYPES).toHaveLength(11);
  });

  it.each([...EDITYPES])('section-13 CR-043 %s round-trips between GraphQL and the domain', (v) => {
    expect(type.serialize(v)).toBe(v.toUpperCase());
    expect(type.parseValue(v.toUpperCase())).toBe(v);
  });

  it('section-13 CR-043 the committed schema.graphql lists the same Editype values', () => {
    const committed = buildSchema(repoFile('apps/api/schema.graphql')).getType('Editype');
    if (!isEnumType(committed)) throw new Error('Editype is not an enum in schema.graphql');
    const names = committed.getValues().map((v) => v.name);
    expect(names).toEqual(EDITYPES.map((v) => v.toUpperCase()));
    expect(names).toEqual(expect.arrayContaining(['IDOC', 'TRADACOMS', 'XLSX', 'TEMPLATE']));
  });
});
