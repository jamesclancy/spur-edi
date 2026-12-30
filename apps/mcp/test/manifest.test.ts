import { readFileSync } from 'node:fs';
import { schema as apiSchema, MCP_PAYLOAD_FIELDS } from '@spur/graphql';
import {
  buildSchema,
  type DefinitionNode,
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

/** The schema coordinates of every mutation field each operation of `manifest` selects. */
export function mutationFields(manifest: Record<string, string>): string[] {
  const found = new Set<string>();
  for (const text of Object.values(manifest)) {
    const typeInfo = new TypeInfo(schema);
    visit(
      parse(text),
      visitWithTypeInfo(typeInfo, {
        Field(node) {
          const parent = typeInfo.getParentType();
          if (parent?.name === 'Mutation') found.add(`Mutation.${node.name.value}`);
        },
      }),
    );
  }
  return [...found].sort();
}

interface EmptyIds {
  operation: string;
  field: string;
  reason: 'empty list' | 'variable default';
}

/** What one operation or fragment does with `ids` on mutation fields, before spreads. */
interface IdsUse {
  /** Mutation fields given an empty `ids` list literal. */
  empty: string[];
  /** Variables passed as `ids`, with the mutation field. */
  variables: { name: string; field: string }[];
  /** Named fragments spread into it. */
  spreads: string[];
}

function idsUse(definition: DefinitionNode): IdsUse {
  const use: IdsUse = { empty: [], variables: [], spreads: [] };
  const typeInfo = new TypeInfo(schema);
  visit(
    definition,
    visitWithTypeInfo(typeInfo, {
      FragmentSpread(node) {
        use.spreads.push(node.name.value);
      },
      Field(node) {
        if (typeInfo.getParentType()?.name !== 'Mutation') return;
        const field = `Mutation.${node.name.value}`;
        for (const arg of node.arguments ?? []) {
          if (arg.name.value !== 'ids') continue;
          if (arg.value.kind === Kind.LIST && arg.value.values.length === 0) use.empty.push(field);
          if (arg.value.kind === Kind.VARIABLE) {
            use.variables.push({ name: arg.value.name.value, field });
          }
        }
      },
    }),
  );
  return use;
}

/**
 * CR-115, WP-818 AC6: every `ids` argument of a mutation field that could be an empty list: an
 * empty list literal, or a variable with any default (fail closed). Each operation is checked with
 * every fragment it reaches through named spreads (cycles included) and inline fragments. The
 * zero-id probe is retired.
 */
export function emptyIdsViolations(manifest: Record<string, string>): EmptyIds[] {
  const found: EmptyIds[] = [];
  for (const text of Object.values(manifest)) {
    const definitions = parse(text).definitions;
    const fragments = new Map<string, IdsUse>();
    for (const d of definitions) {
      if (d.kind === Kind.FRAGMENT_DEFINITION) fragments.set(d.name.value, idsUse(d));
    }
    for (const d of definitions) {
      if (d.kind !== Kind.OPERATION_DEFINITION) continue;
      const operation = d.name?.value ?? 'anonymous';
      const defaulted = new Set(
        (d.variableDefinitions ?? [])
          .filter((v) => v.defaultValue !== undefined)
          .map((v) => v.variable.name.value),
      );
      const reached: IdsUse[] = [idsUse(d)];
      const seen = new Set<string>();
      for (let k = 0; k < reached.length; k++) {
        for (const name of reached[k]?.spreads ?? []) {
          const fragment = fragments.get(name);
          if (fragment !== undefined && !seen.has(name)) {
            seen.add(name);
            reached.push(fragment);
          }
        }
      }
      for (const use of reached) {
        for (const field of use.empty) found.push({ operation, field, reason: 'empty list' });
        for (const v of use.variables) {
          if (defaulted.has(v.name)) {
            found.push({ operation, field: v.field, reason: 'variable default' });
          }
        }
      }
    }
  }
  return found;
}

/** WP-818 AC6: the only mutations the server may send (REQ-MCP-007, Q-955). */
const WRITE_MUTATIONS = [
  'Mutation.reprocessArtifacts',
  'Mutation.resendArtifacts',
  'Mutation.retryArtifacts',
];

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
    // WP-816's three operations, WP-817's twelve, WP-818's four, WP-840's three and WP-819's one.
    expect(Object.keys(committed).length).toBe(23);
  });

  it('REQ-MCP-004 AC5 no operation of the MCP manifest selects a payload field outside the allowlist', () => {
    expect(payloadViolations(committed, schema, PAYLOAD_TOOL_OPERATIONS)).toEqual([]);
  });

  it('REQ-MCP-004 WP-840 AC4 the payload-tool allowlist holds the two payload operations and lists all ten fields', () => {
    expect([...PAYLOAD_TOOL_OPERATIONS].sort()).toEqual(['McpDocumentTree', 'McpFileContent']);
    // Each allowlisted operation is in the manifest and selects exactly its one payload field.
    const allowed = Object.fromEntries(
      Object.entries(committed).filter(([, text]) =>
        [...PAYLOAD_TOOL_OPERATIONS].some((name) => text.includes(`query ${name}(`)),
      ),
    );
    expect(payloadViolations(allowed, schema, new Set())).toEqual([
      { operation: 'McpDocumentTree', field: 'Artifact.tree' },
      { operation: 'McpFileContent', field: 'Artifact.downloadUrl' },
    ]);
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

  it('REQ-MCP-004 AC5 WP-840 AC4 the contract test fails on an operation outside the allowlist that selects tree', () => {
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

  it('REQ-MCP-007 WP-818 AC6 the manifest sends retry, reprocess and resend and no other mutation', () => {
    expect(mutationFields(committed)).toEqual(WRITE_MUTATIONS);
    // CR-115: the role comes from `me { role }`; no mutation is sent to probe it.
    const texts = Object.values(committed);
    expect(emptyIdsViolations(committed)).toEqual([]);
    expect(texts.some((t) => /^query McpMe \{ me \{ role \} \}$/.test(t))).toBe(true);
    const never =
      /discard|runRoute|submitInbound|Channel|Secret|Route|Rule|Partner|Mapping|Grammar|Member|User|Invitation|ApiKey|Config|Bundle|Tenant|Webhook|Alert/;
    for (const field of mutationFields(committed)) expect(field).not.toMatch(never);
  });

  it('REQ-MCP-007 WP-818 AC6 the mutation contract check finds discard, run route and key operations', () => {
    const fixture = {
      [hash(8)]:
        'mutation Drop($ids: [ID!]!) { gone: discardArtifacts(ids: $ids, reason: "x") { affected } }',
      [hash(9)]: 'mutation Poll($id: ID!) { runRoute(routeId: $id) { run { id } } }',
      [hash(10)]: 'mutation Key { createApiKey(name: "k", scopes: ["admin"]) { secret } }',
      [hash(11)]:
        'mutation Secret($id: ID!) { setChannelSecret(channelId: $id, secret: {}) { errors { code } } }',
    };
    expect(mutationFields(fixture)).toEqual([
      'Mutation.createApiKey',
      'Mutation.discardArtifacts',
      'Mutation.runRoute',
      'Mutation.setChannelSecret',
    ]);
  });

  it('REQ-MCP-007 CR-115 WP-818 AC6 the contract check fails on an ids list that may be empty', () => {
    const fixture = {
      [hash(12)]: 'mutation Inline { retryArtifacts(ids: []) { errors { code } } }',
      [hash(13)]: `
        mutation Defaulted($ids: [ID!]! = []) { retryArtifacts(ids: $ids) { errors { code } } }
      `,
      [hash(14)]: `
        mutation Filled($ids: [ID!] = ["01940000-0000-7000-8000-000000000001"]) {
          resendArtifacts(ids: $ids) { errors { code } }
        }
      `,
      [hash(15)]: 'mutation Aliased { again: reprocessArtifacts(ids: [ ]) { errors { code } } }',
      [hash(16)]: `
        mutation Fine($ids: [ID!]!) { retryArtifacts(ids: $ids) { errors { code } } }
      `,
    };
    expect(emptyIdsViolations(fixture)).toEqual([
      { operation: 'Inline', field: 'Mutation.retryArtifacts', reason: 'empty list' },
      { operation: 'Defaulted', field: 'Mutation.retryArtifacts', reason: 'variable default' },
      { operation: 'Filled', field: 'Mutation.resendArtifacts', reason: 'variable default' },
      { operation: 'Aliased', field: 'Mutation.reprocessArtifacts', reason: 'empty list' },
    ]);
  });

  it('REQ-MCP-007 CR-115 WP-818 AC6 the empty-ids check follows named and inline fragments', () => {
    const fixture = {
      [hash(17)]: `
        mutation Spread { ...Probe }
        fragment Probe on Mutation { retryArtifacts(ids: []) { errors { code } } }
      `,
      [hash(18)]: `
        mutation Hidden($ids: [ID!]! = []) { ...Outer }
        fragment Outer on Mutation { ...Inner }
        fragment Inner on Mutation { resendArtifacts(ids: $ids) { errors { code } } }
      `,
      [hash(19)]: `
        mutation Inline($ids: [ID!] = []) { ... on Mutation { reprocessArtifacts(ids: $ids) { errors { code } } } }
      `,
      [hash(20)]: `
        mutation Loop { ...A }
        fragment A on Mutation { ...B retryArtifacts(ids: []) { errors { code } } }
        fragment B on Mutation { ...A }
      `,
      [hash(21)]: `
        mutation Clean($ids: [ID!]!) { ...Ok }
        fragment Ok on Mutation { retryArtifacts(ids: $ids) { errors { code } } }
      `,
    };
    expect(emptyIdsViolations(fixture)).toEqual([
      { operation: 'Spread', field: 'Mutation.retryArtifacts', reason: 'empty list' },
      { operation: 'Hidden', field: 'Mutation.resendArtifacts', reason: 'variable default' },
      { operation: 'Inline', field: 'Mutation.reprocessArtifacts', reason: 'variable default' },
      { operation: 'Loop', field: 'Mutation.retryArtifacts', reason: 'empty list' },
    ]);
  });
});
