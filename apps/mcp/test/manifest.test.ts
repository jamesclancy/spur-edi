import { readFileSync } from 'node:fs';
import { schema as apiSchema, MCP_PAYLOAD_FIELDS } from '@spur/graphql';
import {
  buildSchema,
  type GraphQLSchema,
  isAbstractType,
  Kind,
  parse,
  TypeInfo,
  visit,
  visitWithTypeInfo,
} from 'graphql';
import { describe, expect, it } from 'vitest';
import { PAYLOAD_FIELDS, PAYLOAD_TOOL_OPERATIONS } from '../src/payload-tools.ts';

// WP-816 deliverable 4, AC5 (REQ-MCP-004, Q-957, CR-094): the manifest contract test. It walks
// every operation of the MCP manifest with the API schema's type information, so a payload field
// reached through a fragment, an alias or an abstract type is found, and fails when one is
// selected by an operation that is not on the payload-tool allowlist.

const schema = buildSchema(
  readFileSync(new URL('../../api/schema.graphql', import.meta.url), 'utf8'),
);
const read = (path: string) =>
  JSON.parse(readFileSync(new URL(path, import.meta.url), 'utf8')) as Record<string, string>;
const committed = read('../persisted-documents.json');
// Written by `pnpm --filter @spur/mcp codegen`, which turbo runs before test.
const generated = read('../src/gql/persisted-documents.json');

interface Violation {
  operation: string;
  field: string;
}

/** Every payload field each operation of `manifest` selects, outside `allowlist`. */
export function payloadViolations(
  manifest: Record<string, string>,
  graphqlSchema: GraphQLSchema,
  allowlist: ReadonlySet<string>,
): Violation[] {
  const payload = new Set<string>(PAYLOAD_FIELDS);
  const violations: Violation[] = [];
  for (const text of Object.values(manifest)) {
    const document = parse(text);
    // A fragment is checked against every operation of its document, as it may be spread there.
    const operations = document.definitions.flatMap((d) =>
      d.kind === Kind.OPERATION_DEFINITION ? [d.name?.value ?? 'anonymous'] : [],
    );
    const found = new Set<string>();
    const typeInfo = new TypeInfo(graphqlSchema);
    visit(
      document,
      visitWithTypeInfo(typeInfo, {
        Field(node) {
          const parent = typeInfo.getParentType();
          if (parent == null) return;
          const owners = isAbstractType(parent)
            ? graphqlSchema.getPossibleTypes(parent).map((t) => t.name)
            : [parent.name];
          for (const owner of owners) {
            const coordinate = `${owner}.${node.name.value}`;
            if (payload.has(coordinate)) found.add(coordinate);
          }
        },
      }),
    );
    for (const operation of operations) {
      if (allowlist.has(operation)) continue;
      for (const field of found) violations.push({ operation, field });
    }
  }
  return violations;
}

/**
 * WP-839 (REQ-MCP-004, CR-094): how the MCP server's payload list and the API's guard differ.
 * `unguarded`: listed here but not guarded by the API on MCP requests. `unlisted`: guarded by the
 * API but missing here, so the allowlist check above would not see it.
 */
export function guardMismatch(payloadFields: readonly string[], graphqlSchema: GraphQLSchema) {
  const guarded = new Set<string>();
  for (const type of Object.values(graphqlSchema.getTypeMap())) {
    if (type.name.startsWith('__') || !('getFields' in type)) continue;
    for (const field of Object.values(type.getFields())) {
      const mark = (field as { extensions?: { mcpPayloadField?: unknown } }).extensions
        ?.mcpPayloadField;
      if (mark === `${type.name}.${field.name}`) guarded.add(mark);
    }
  }
  const listed = new Set(payloadFields);
  return {
    unguarded: [...listed].filter((c) => !guarded.has(c)).sort(),
    unlisted: [...guarded].filter((c) => !listed.has(c)).sort(),
  };
}

const hash = (n: number) => `sha256:${String(n).repeat(64).slice(0, 64)}`;

describe('WP-816 MCP manifest', () => {
  it('REQ-API-006 AC3 the committed manifest matches codegen output', () => {
    expect(committed).toEqual(generated);
    // WP-816's three operations and WP-817's twelve.
    expect(Object.keys(committed).length).toBe(15);
  });

  it('REQ-MCP-004 AC5 no operation of the MCP manifest selects a payload field outside the allowlist', () => {
    expect(payloadViolations(committed, schema, PAYLOAD_TOOL_OPERATIONS)).toEqual([]);
  });

  it('REQ-MCP-004 AC5 WP-817 AC1 the payload-tool allowlist is empty and lists all ten fields', () => {
    expect([...PAYLOAD_TOOL_OPERATIONS]).toEqual([]);
    expect([...PAYLOAD_FIELDS].sort()).toEqual([
      'Artifact.downloadUrl',
      'Artifact.tree',
      'ConfigBundle.downloadUrl',
      'DryRunOutput.preview',
      'MappingTestCase.expectedDownloadUrl',
      'MappingTestCase.inputDownloadUrl',
      'MappingTestCaseResult.diff',
      'MappingTestCaseResult.output',
      'ParseResult.tree',
      'PresignedUpload.url',
    ]);
    for (const coordinate of PAYLOAD_FIELDS) {
      const [type, field] = coordinate.split('.');
      const named = schema.getType(type ?? '');
      expect(
        named && 'getFields' in named ? named.getFields()[field ?? ''] : undefined,
      ).toBeDefined();
    }
  });

  it('REQ-MCP-004 WP-839 every payload field of the MCP server is guarded by the API, and no other', () => {
    expect(guardMismatch(PAYLOAD_FIELDS, apiSchema)).toEqual({ unguarded: [], unlisted: [] });
    expect([...MCP_PAYLOAD_FIELDS].sort()).toEqual([...PAYLOAD_FIELDS].sort());
  });

  it('REQ-MCP-004 WP-839 the guard check fails on a field added to either list alone', () => {
    expect(guardMismatch([...PAYLOAD_FIELDS, 'Artifact.events'], apiSchema)).toEqual({
      unguarded: ['Artifact.events'],
      unlisted: [],
    });
    expect(
      guardMismatch(
        PAYLOAD_FIELDS.filter((c) => c !== 'PresignedUpload.url'),
        apiSchema,
      ),
    ).toEqual({ unguarded: [], unlisted: ['PresignedUpload.url'] });
  });

  it('REQ-MCP-004 AC5 the contract test fails on an operation that selects tree', () => {
    const fixture = { [hash(1)]: 'query Peek($id: ID!) { artifact(id: $id) { id tree } }' };
    expect(payloadViolations(fixture, schema, PAYLOAD_TOOL_OPERATIONS)).toEqual([
      { operation: 'Peek', field: 'Artifact.tree' },
    ]);
  });

  it('REQ-MCP-004 AC5 the contract test fails on downloadUrl selected through a fragment', () => {
    const fixture = {
      [hash(2)]: `
        query Sneak($id: ID!) { trace(artifactId: $id) { nodes { ...Leak } } }
        fragment Leak on Artifact { id link: downloadUrl }
      `,
      [hash(3)]: `
        query TestCases($id: ID!) { mapping(id: $id) { testCases { ...Files } } }
        fragment Files on MappingTestCase { name inputDownloadUrl }
      `,
    };
    expect(payloadViolations(fixture, schema, PAYLOAD_TOOL_OPERATIONS)).toEqual([
      { operation: 'Sneak', field: 'Artifact.downloadUrl' },
      { operation: 'TestCases', field: 'MappingTestCase.inputDownloadUrl' },
    ]);
    expect(payloadViolations(fixture, schema, new Set(['Sneak', 'TestCases']))).toEqual([]);
  });

  it('REQ-MCP-004 WP-817 AC1 the contract test fails on each payload field WP-817 adds', () => {
    const fixture = {
      [hash(4)]: `
        mutation RunCases($id: ID!) {
          testMapping(mappingId: $id, draft: true) { cases { passed output diff } }
        }
      `,
      [hash(5)]: 'query Bundles { configBundles { id downloadUrl } }',
      [hash(6)]: `
        mutation Dry($id: ID!, $key: String!) {
          dryRunRoute(routeId: $id, uploadKey: $key) { outputs { preview } }
        }
      `,
      [hash(7)]: `
        mutation Upload($name: String!) { createUpload(purpose: SAMPLE, filename: $name) { url } }
      `,
    };
    expect(payloadViolations(fixture, schema, PAYLOAD_TOOL_OPERATIONS)).toEqual([
      { operation: 'RunCases', field: 'MappingTestCaseResult.output' },
      { operation: 'RunCases', field: 'MappingTestCaseResult.diff' },
      { operation: 'Bundles', field: 'ConfigBundle.downloadUrl' },
      { operation: 'Dry', field: 'DryRunOutput.preview' },
      { operation: 'Upload', field: 'PresignedUpload.url' },
    ]);
  });
});
