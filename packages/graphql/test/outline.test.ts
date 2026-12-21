import {
  type DefinitionNode,
  type GraphQLField,
  type GraphQLInputField,
  isEnumType,
  isInputObjectType,
  isObjectType,
  isScalarType,
  Kind,
  parse,
  print,
} from 'graphql';
import { describe, expect, it } from 'vitest';
import { schema } from '../src/schema/index.ts';
import { testFile } from './helpers.ts';

type Named = DefinitionNode & { name: { value: string } };

const definitions = (file: string) =>
  parse(testFile(file)).definitions.filter((d): d is Named => 'name' in d && d.name !== undefined);

/** Differences between one definition in a reference document and the emitted schema. */
function differences(def: Named): string[] {
  const name = def.name.value;
  const type = schema.getType(name);
  if (type === undefined) return [`type ${name} is missing`];
  const problems: string[] = [];
  const sameNames = (what: string, expected: string[], actual: string[]) => {
    if (expected.slice().sort().join() !== actual.slice().sort().join()) {
      problems.push(`${what}: expected ${expected.join(', ')}; found ${actual.join(', ')}`);
    }
  };
  switch (def.kind) {
    case Kind.SCALAR_TYPE_DEFINITION:
      if (!isScalarType(type)) problems.push(`${name} is not a scalar`);
      break;
    case Kind.ENUM_TYPE_DEFINITION:
      if (!isEnumType(type)) return [`${name} is not an enum`];
      sameNames(
        `${name} values`,
        (def.values ?? []).map((v) => v.name.value),
        type.getValues().map((v) => v.name),
      );
      break;
    case Kind.OBJECT_TYPE_DEFINITION:
    case Kind.INPUT_OBJECT_TYPE_DEFINITION: {
      const isInput = def.kind === Kind.INPUT_OBJECT_TYPE_DEFINITION;
      if (
        (!isInputObjectType(type) && !isObjectType(type)) ||
        isInput !== isInputObjectType(type)
      ) {
        return [`${name} is not an ${isInput ? 'input' : 'object'} type`];
      }
      const fields = type.getFields() as Record<
        string,
        GraphQLField<unknown, unknown> | GraphQLInputField
      >;
      const expectedFields = def.fields ?? [];
      // Query and Mutation span several sections; everything else must match exactly.
      if (name !== 'Query' && name !== 'Mutation') {
        sameNames(
          `${name} fields`,
          expectedFields.map((f) => f.name.value),
          Object.keys(fields),
        );
      }
      for (const f of expectedFields) {
        const actual = fields[f.name.value];
        if (actual === undefined) {
          problems.push(`${name}.${f.name.value} is missing`);
          continue;
        }
        if (String(actual.type) !== print(f.type)) {
          problems.push(`${name}.${f.name.value}: ${print(f.type)} expected, ${actual.type} found`);
        }
        const args = 'arguments' in f ? (f.arguments ?? []) : [];
        const actualArgs = 'args' in actual ? actual.args : [];
        sameNames(
          `${name}.${f.name.value} arguments`,
          args.map((a) => a.name.value),
          actualArgs.map((a) => a.name),
        );
        for (const a of args) {
          const found = actualArgs.find((x) => x.name === a.name.value);
          if (found && String(found.type) !== print(a.type)) {
            problems.push(`${name}.${f.name.value}(${a.name.value}): ${print(a.type)} expected`);
          }
        }
      }
      break;
    }
    default:
      problems.push(`${name}: unexpected definition kind ${def.kind}`);
  }
  return problems;
}

describe('section 13 schema outline', () => {
  const defs = definitions('section-13-outline.graphql');

  it('WP-008-AC1 the outline file parses and has the outline definitions', () => {
    expect(defs.map((d) => d.name.value)).toEqual(
      expect.arrayContaining(['Query', 'Mutation', 'Artifact', 'ArtifactFilter', 'Trace']),
    );
  });

  it.each(defs.map((d) => [d.name.value, d] as const))(
    'WP-008-AC1 %s matches the emitted schema: names, arguments, nullability, list shape',
    (_, def) => {
      expect(differences(def)).toEqual([]);
    },
  );

  it('WP-008-AC1 Query and Mutation have no fields beyond the outline', () => {
    for (const root of ['Query', 'Mutation']) {
      const def = defs.find((d) => d.name.value === root);
      const expected = def && 'fields' in def ? (def.fields ?? []).map((f) => f.name.value) : [];
      const type = root === 'Query' ? schema.getQueryType() : schema.getMutationType();
      expect(Object.keys(type?.getFields() ?? {}).sort()).toEqual(expected.sort());
    }
  });
});

describe('WP-008 appendix type definitions', () => {
  const defs = definitions('wp-008-appendix.graphql');

  it.each(defs.map((d) => [d.name.value, d] as const))(
    'WP-008-AC2 %s is fully defined as in the appendix',
    (_, def) => {
      expect(differences(def)).toEqual([]);
    },
  );
});
