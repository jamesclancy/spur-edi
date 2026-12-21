import {
  buildSchema,
  type GraphQLNamedType,
  getNamedType,
  isInputObjectType,
  isObjectType,
  specifiedScalarTypes,
  validateSchema,
} from 'graphql';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/schema/index.ts';
import { emitSdl } from '../src/sdl.ts';
import { repoFile } from './helpers.ts';

/** Every named type reachable from Query and Mutation through fields, arguments and inputs. */
function reachableTypes(): Set<string> {
  const seen = new Set<string>();
  const visit = (type: GraphQLNamedType) => {
    if (seen.has(type.name)) return;
    seen.add(type.name);
    if (isObjectType(type)) {
      for (const field of Object.values(type.getFields())) {
        visit(getNamedType(field.type));
        for (const arg of field.args) visit(getNamedType(arg.type));
      }
    } else if (isInputObjectType(type)) {
      for (const field of Object.values(type.getFields())) visit(getNamedType(field.type));
    }
  };
  for (const root of [schema.getQueryType(), schema.getMutationType()]) if (root) visit(root);
  return seen;
}

describe('schema validity', () => {
  it('WP-008-AC2 the emitted schema passes graphql-js validateSchema', () => {
    expect(validateSchema(schema)).toEqual([]);
    expect(validateSchema(buildSchema(repoFile('apps/api/schema.graphql')))).toEqual([]);
  });

  it('WP-008-AC2 the schema has no unused types', () => {
    const reachable = reachableTypes();
    const unused = Object.keys(schema.getTypeMap()).filter(
      (name) =>
        !name.startsWith('__') &&
        !specifiedScalarTypes.some((s) => s.name === name) &&
        !reachable.has(name),
    );
    expect(unused).toEqual([]);
  });

  it('REQ-API-002 every connection follows the Relay shape and has a matching edge type', () => {
    const connections = Object.values(schema.getTypeMap()).filter(
      (t) => isObjectType(t) && t.name.endsWith('Connection'),
    );
    expect(connections.length).toBeGreaterThanOrEqual(6);
    for (const connection of connections) {
      if (!isObjectType(connection)) continue;
      const node = connection.name.replace(/Connection$/, '');
      const fields = connection.getFields();
      expect(Object.keys(fields).sort()).toEqual(['edges', 'pageInfo']);
      expect(String(fields.edges?.type)).toBe(`[${node}Edge!]!`);
      expect(String(fields.pageInfo?.type)).toBe('PageInfo!');
      const edge = schema.getType(`${node}Edge`);
      if (!isObjectType(edge)) throw new Error(`${node}Edge is missing`);
      const edgeFields = edge.getFields();
      expect(String(edgeFields.cursor?.type)).toBe('String!');
      expect(String(edgeFields.node?.type)).toBe(`${node}!`);
    }
    const pageInfo = schema.getType('PageInfo');
    if (!isObjectType(pageInfo)) throw new Error('PageInfo is missing');
    expect(
      Object.fromEntries(Object.values(pageInfo.getFields()).map((f) => [f.name, String(f.type)])),
    ).toEqual({
      hasNextPage: 'Boolean!',
      hasPreviousPage: 'Boolean!',
      startCursor: 'String',
      endCursor: 'String',
    });
  });

  it('REQ-API-002 ids are raw UUIDs: there is no Relay Node interface or node query', () => {
    expect(schema.getType('Node')).toBeUndefined();
    expect(schema.getQueryType()?.getFields().node).toBeUndefined();
  });

  it('REQ-API-004 every mutation payload type carries errors: [UserError!]!', () => {
    const payloads = Object.values(schema.getMutationType()?.getFields() ?? {})
      .map((f) => getNamedType(f.type))
      .filter((t) => isObjectType(t) && 'errors' in t.getFields());
    expect(payloads.length).toBeGreaterThanOrEqual(15);
    for (const payload of payloads) {
      if (isObjectType(payload)) {
        expect(String(payload.getFields().errors?.type)).toBe('[UserError!]!');
      }
    }
  });
});

describe('committed SDL', () => {
  it('WP-008-AC3 apps/api/schema.graphql equals the emitted SDL', () => {
    expect(repoFile('apps/api/schema.graphql')).toBe(emitSdl());
  });
});
