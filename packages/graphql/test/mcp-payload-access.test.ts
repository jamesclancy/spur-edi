import type { Role } from '@spur/domain';
import type { GraphQLError, GraphQLObjectType, GraphQLResolveInfo } from 'graphql';
import { describe, expect, it } from 'vitest';
import type { McpRequest } from '../src/builder.ts';
import { createContext } from '../src/context.ts';
import { MCP_PAYLOAD_ACCESS_OFF, MCP_SETTING_CHANGE_MESSAGE } from '../src/errors.ts';
import { MCP_PAYLOAD_FIELDS } from '../src/mcp-payload.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { MOCK_TEST_IDS } from '../src/mocks/mapping-tests.ts';
import type { World } from '../src/records.ts';
import { schema } from '../src/schema/index.ts';
import { createMockSources } from '../src/sources/mock.ts';
import { fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-839 (CR-094, Q-957, REQ-MCP-004, REQ-MCP-010) over the mock sources. MCP request detection
// and the Postgres setting are covered by apps/api/test/mcp-payload-access.test.ts and
// apps/api/test/mcp-payload-access.int.test.ts.

const [acme, globex] = I.tenant as unknown as [string, string];
const CALL = '0b7d2b8e-4b55-4c3a-9a43-0d6f4c9b2a11';
const DOCUMENT = I.artifact[1] as string;
const MCP: McpRequest = { rules: ['headers'], callId: CALL };
const sampleKey = `t/${acme}/uploads/sample/01940000-0000-7000-8000-00000000c0df`;

const as = (
  role: Role,
  world: World,
  mcp: McpRequest | null,
  options: { kind?: 'user' | 'api-key'; tenantId?: string } = {},
) => {
  const clock = fixedClock();
  const principal = {
    ...STUB_PRINCIPAL,
    kind: options.kind ?? 'user',
    role,
    tenantId: options.tenantId ?? acme,
  };
  return createContext({
    principal,
    clock,
    sources: createMockSources(world, principal.tenantId, clock, principal.userId),
    world,
    mcp,
  });
};

const tenantOf = (world: World, id: string = acme) => {
  const tenant = world.tenants.find((t) => t.id === id);
  if (tenant === undefined) throw new Error('no fixture tenant');
  return tenant;
};
const withAccess = (on: boolean, world: World = createMockWorld()) => {
  tenantOf(world).mcpPayloadAccess = on;
  return world;
};
const events = (world: World, action: string, tenantId: string = acme) =>
  world.data[tenantId]?.auditEvents.filter((e) => e.action === action) ?? [];

const SET = `mutation ($enabled: Boolean!) {
  setTenantMcpPayloadAccess(enabled: $enabled) {
    tenant { id mcpPayloadAccess }
    errors { field code message }
  }
}`;
const MINE = '{ me { memberships { tenant { id mcpPayloadAccess } } } }';

type Errors =
  | readonly {
      message: string;
      path?: readonly (string | number)[];
      extensions?: Record<string, unknown>;
    }[]
  | undefined;
/** Every value under `key` anywhere in `data`. */
const valuesOf = (data: unknown, key: string): unknown[] => {
  if (Array.isArray(data)) return data.flatMap((d) => valuesOf(d, key));
  if (data === null || typeof data !== 'object') return [];
  return Object.entries(data).flatMap(([k, v]) => (k === key ? [v] : valuesOf(v, key)));
};
const reasonsAt = (errors: Errors, field: string) =>
  (errors ?? [])
    .filter((e) => e.path?.at(-1) === field)
    .map((e) => [e.extensions?.code, e.extensions?.reason ?? null]);

describe('WP-839 AC1 CR-094 setTenantMcpPayloadAccess and Tenant.mcpPayloadAccess', () => {
  it('WP-839 AC1 CR-094 a tenant without the setting reads false', async () => {
    const result = await run(MINE, {}, as('admin', createMockWorld(), null));
    expect(result.errors).toBeUndefined();
    expect(result.data?.me.memberships.map((m: { tenant: unknown }) => m.tenant)).toEqual([
      { id: acme, mcpPayloadAccess: false },
      { id: globex, mcpPayloadAccess: false },
    ]);
  });

  it('WP-839 AC1 REQ-SEC-008 REQ-API-008 an admin turns it on and off; each change is audited with before and after', async () => {
    const world = createMockWorld();
    const on = await run(SET, { enabled: true }, as('admin', world, null));
    expect(on.errors).toBeUndefined();
    expect(on.data?.setTenantMcpPayloadAccess).toEqual({
      tenant: { id: acme, mcpPayloadAccess: true },
      errors: [],
    });
    expect(tenantOf(world).mcpPayloadAccess).toBe(true);
    // The other tenant is untouched (REQ-SEC-001).
    expect(tenantOf(world, globex).mcpPayloadAccess).not.toBe(true);
    const off = await run(SET, { enabled: false }, as('admin', world, null));
    expect(off.data?.setTenantMcpPayloadAccess.tenant).toEqual({
      id: acme,
      mcpPayloadAccess: false,
    });
    expect(
      events(world, 'setTenantMcpPayloadAccess').map((e) => [
        e.entityType,
        e.entityId,
        e.before,
        e.after,
      ]),
    ).toEqual([
      ['tenant', acme, { mcpPayloadAccess: false }, { mcpPayloadAccess: true }],
      ['tenant', acme, { mcpPayloadAccess: true }, { mcpPayloadAccess: false }],
    ]);
  });

  it('WP-839 AC1 section 15 every role below Admin is refused, and nothing changes or is audited', async () => {
    for (const role of ['developer', 'operator', 'viewer'] as const) {
      const world = createMockWorld();
      const result = await run(SET, { enabled: true }, as(role, world, null));
      expect(result.errors?.map((e) => e.extensions?.code)).toEqual(['FORBIDDEN']);
      expect(tenantOf(world).mcpPayloadAccess).not.toBe(true);
      expect(events(world, 'setTenantMcpPayloadAccess')).toEqual([]);
    }
  });

  for (const rule of ['headers', 'manifest', 'client'] as const) {
    it(`WP-839 AC1 Q-957 CR-094 an Admin's MCP request (${rule}) cannot change the setting; nothing changes or is audited`, async () => {
      for (const [start, enabled] of [
        [false, true],
        [true, false],
      ] as const) {
        const world = withAccess(start);
        const mcp: McpRequest = { rules: [rule], callId: rule === 'headers' ? CALL : null };
        const result = await run(SET, { enabled }, as('admin', world, mcp));
        expect(result.errors?.map((e) => [e.extensions?.code, e.message])).toEqual([
          ['FORBIDDEN', MCP_SETTING_CHANGE_MESSAGE],
        ]);
        expect(result.data?.setTenantMcpPayloadAccess ?? null).toBeNull();
        expect(tenantOf(world).mcpPayloadAccess).toBe(start);
        expect(events(world, 'setTenantMcpPayloadAccess')).toEqual([]);
      }
    });
  }

  it('WP-839 AC1 the setting cannot be changed before a tenant is chosen', async () => {
    const world = createMockWorld();
    const ctx = as('admin', world, null);
    ctx.principal.tenantId = null;
    ctx.principal.role = null;
    const result = await run(SET, { enabled: true }, ctx);
    expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(tenantOf(world).mcpPayloadAccess).not.toBe(true);
  });
});

/**
 * One operation per payload field of REQ-MCP-004, reaching it in the mock world. Every operation
 * runs as Admin, so the field's own role check passes and only the MCP guard can refuse it.
 */
const PAYLOAD_OPERATIONS: Record<
  (typeof MCP_PAYLOAD_FIELDS)[number],
  { document: string; variables: Record<string, unknown> }
> = {
  'Artifact.tree': {
    document: 'query ($id: ID!) { artifact(id: $id) { tree } }',
    variables: { id: DOCUMENT },
  },
  'Artifact.downloadUrl': {
    document: 'query ($id: ID!) { artifact(id: $id) { downloadUrl } }',
    variables: { id: DOCUMENT },
  },
  'ParseResult.tree': {
    document:
      'mutation ($g: ID!, $k: String!) { parseSample(grammarId: $g, uploadKey: $k) { tree } }',
    variables: { g: I.grammar[0], k: sampleKey },
  },
  'MappingTestCase.inputDownloadUrl': {
    document: 'query ($id: ID!) { mapping(id: $id) { testCases { inputDownloadUrl } } }',
    variables: { id: MOCK_TEST_IDS.mapping },
  },
  'MappingTestCase.expectedDownloadUrl': {
    document: 'query ($id: ID!) { mapping(id: $id) { testCases { expectedDownloadUrl } } }',
    variables: { id: MOCK_TEST_IDS.mapping },
  },
  'MappingTestCaseResult.output': {
    document:
      'mutation ($id: ID!) { testMapping(mappingId: $id, draft: true) { cases { output } } }',
    variables: { id: MOCK_TEST_IDS.mapping },
  },
  'MappingTestCaseResult.diff': {
    document: 'mutation ($id: ID!) { testMapping(mappingId: $id, draft: true) { cases { diff } } }',
    variables: { id: MOCK_TEST_IDS.mapping },
  },
  'DryRunOutput.preview': {
    document:
      'mutation ($r: ID!, $k: String!) { dryRunRoute(routeId: $r, uploadKey: $k) { outputs { preview } } }',
    variables: { r: I.route[0], k: sampleKey },
  },
  'ConfigBundle.downloadUrl': {
    document: 'mutation { exportConfig(scope: { all: true }) { bundle { downloadUrl } } }',
    variables: {},
  },
  'PresignedUpload.url': {
    document: 'mutation { createUpload(purpose: INBOUND, filename: "orders.edi") { url } }',
    variables: {},
  },
};

describe('WP-839 AC2 REQ-MCP-004 every payload field is guarded on MCP requests', () => {
  it('WP-839 AC2 REQ-MCP-004 the guarded list is exactly the ten payload fields, each present in the schema', () => {
    expect([...MCP_PAYLOAD_FIELDS].sort()).toEqual([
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
    for (const coordinate of MCP_PAYLOAD_FIELDS) {
      const [type, field] = coordinate.split('.') as [string, string];
      const def = (
        schema.getType(type) as { getFields?: () => Record<string, unknown> }
      ).getFields?.()[field] as { extensions?: Record<string, unknown> } | undefined;
      expect(def, coordinate).toBeDefined();
      expect(def?.extensions?.mcpPayloadField, coordinate).toBe(coordinate);
    }
  });

  for (const coordinate of MCP_PAYLOAD_FIELDS) {
    const field = coordinate.split('.')[1] as string;
    const { document, variables } = PAYLOAD_OPERATIONS[coordinate];

    it(`WP-839 AC2 REQ-MCP-010 ${coordinate}: setting off, an MCP request is refused with MCP_PAYLOAD_ACCESS_OFF`, async () => {
      const world = withAccess(false);
      const result = await run(document, variables, as('admin', world, MCP));
      const refusals = reasonsAt(result.errors, field);
      expect(refusals.length, JSON.stringify(result.errors)).toBeGreaterThan(0);
      for (const r of refusals) expect(r).toEqual(['FORBIDDEN', MCP_PAYLOAD_ACCESS_OFF]);
      // Refused before the payload is read: no payload audit of any kind.
      expect(events(world, 'mcp.payload_read')).toEqual([]);
      expect(events(world, 'artifact.view')).toEqual([]);
      expect(events(world, 'artifact.download')).toEqual([]);
    });

    it(`WP-839 AC2 ${coordinate}: the same field from a console request is served as before`, async () => {
      const world = withAccess(false);
      const result = await run(document, variables, as('admin', world, null));
      expect(reasonsAt(result.errors, field)).toEqual([]);
      expect(events(world, 'mcp.payload_read')).toEqual([]);
    });

    it(`WP-839 AC3 REQ-MCP-010 ${coordinate}: setting on, an MCP request as Admin is served`, async () => {
      const world = withAccess(true);
      const result = await run(document, variables, as('admin', world, MCP));
      expect(reasonsAt(result.errors, field)).toEqual([]);
    });

    it(`WP-839 AC3 REQ-MCP-010 ${coordinate}: setting on, a Viewer's MCP request gets the role refusal`, async () => {
      const world = withAccess(true);
      const result = await run(document, variables, as('viewer', world, MCP));
      // Refused with the role refusal at the field, or before it at the operation the Viewer
      // may not run; the field's value never comes back.
      const refused = (result.errors ?? []).filter(
        (e) => e.path !== undefined && (e.path.at(-1) === field || !e.path.includes(field)),
      );
      expect(refused.length, JSON.stringify(result.errors)).toBeGreaterThan(0);
      for (const e of refused) {
        expect([e.extensions?.code, e.extensions?.reason]).toEqual(['FORBIDDEN', undefined]);
      }
      // A Viewer may read an artifact, so an Artifact field is refused at the field itself.
      if (coordinate.startsWith('Artifact.')) {
        for (const e of refused) expect(e.path?.at(-1), JSON.stringify(e)).toBe(field);
      }
      expect(valuesOf(result.data, field).filter((v) => v != null)).toEqual([]);
      expect(events(world, 'mcp.payload_read')).toEqual([]);
    });

    it(`WP-839 AC3 REQ-MCP-010 ${coordinate}: the guard itself refuses a Viewer before reading the payload`, async () => {
      const [typeName = '', fieldName = ''] = coordinate.split('.');
      const type = schema.getType(typeName) as GraphQLObjectType;
      const resolve = type.getFields()[fieldName]?.resolve;
      expect(resolve).toBeDefined();
      const reads: PropertyKey[] = [];
      const parent = new Proxy({}, { get: (_, key) => void reads.push(key) });
      const ctx = as('viewer', withAccess(true), MCP);
      let error: unknown;
      try {
        await resolve?.(parent, {}, ctx, {} as GraphQLResolveInfo);
      } catch (e) {
        error = e;
      }
      expect((error as GraphQLError | undefined)?.extensions).toMatchObject({ code: 'FORBIDDEN' });
      expect((error as GraphQLError).extensions.reason).toBeUndefined();
      expect(reads).toEqual([]);
    });
  }
});

const TREE = 'query ($id: ID!) { artifact(id: $id) { id tree } }';
const URL_AND_TREE =
  'query ($id: ID!) { a: artifact(id: $id) { tree downloadUrl } b: artifact(id: $id) { again: tree } }';

describe('WP-839 AC3 REQ-SEC-008 payload reads through MCP are audited', () => {
  it('WP-839 AC3 REQ-MCP-010 an Operator gets the tree and one mcp.payload_read entry naming the field and call', async () => {
    const world = withAccess(true);
    const result = await run(TREE, { id: DOCUMENT }, as('operator', world, MCP));
    expect(result.errors).toBeUndefined();
    expect(result.data?.artifact.tree).toEqual({ segments: [] });
    expect(
      events(world, 'mcp.payload_read').map((e) => [e.entityType, e.entityId, e.before, e.after]),
    ).toEqual([['artifact', DOCUMENT, null, { field: 'Artifact.tree', callId: CALL }]]);
    // Besides the existing tree view audit (REQ-SEC-008).
    expect(events(world, 'artifact.view')).toHaveLength(1);
  });

  it('WP-839 AC3 one entry per artifact and field, however often the request selects it; downloads keep their own audit', async () => {
    const world = withAccess(true);
    const result = await run(URL_AND_TREE, { id: DOCUMENT }, as('operator', world, MCP));
    expect(result.errors).toBeUndefined();
    expect(
      events(world, 'mcp.payload_read')
        .map((e) => [e.entityId, (e.after as { field?: string } | null)?.field])
        .sort(),
    ).toEqual([
      [DOCUMENT, 'Artifact.downloadUrl'],
      [DOCUMENT, 'Artifact.tree'],
    ]);
    expect(events(world, 'artifact.download')).toHaveLength(1);
  });

  it('WP-839 AC3 a request detected without headers records a null call id', async () => {
    const world = withAccess(true);
    await run(TREE, { id: DOCUMENT }, as('operator', world, { rules: ['manifest'], callId: null }));
    expect(events(world, 'mcp.payload_read').map((e) => e.after)).toEqual([
      { field: 'Artifact.tree', callId: null },
    ]);
  });

  it('WP-839 AC3 REQ-MCP-010 a Viewer is refused even with the setting on, and nothing is audited', async () => {
    const world = withAccess(true);
    const result = await run(TREE, { id: DOCUMENT }, as('viewer', world, MCP));
    expect(result.data?.artifact.tree ?? null).toBeNull();
    expect(result.errors?.map((e) => [e.extensions?.code, e.extensions?.reason])).toEqual([
      ['FORBIDDEN', undefined],
    ]);
    expect(events(world, 'mcp.payload_read')).toEqual([]);
  });

  it('WP-839 AC3 a Viewer with the setting off learns only that access is off', async () => {
    const result = await run(TREE, { id: DOCUMENT }, as('viewer', withAccess(false), MCP));
    expect(result.errors?.map((e) => e.extensions?.reason)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC3 REQ-SEC-005 an Operator API key is treated like an Operator user', async () => {
    const world = withAccess(true);
    const result = await run(
      TREE,
      { id: DOCUMENT },
      as('operator', world, MCP, { kind: 'api-key' }),
    );
    expect(result.errors).toBeUndefined();
    expect(events(world, 'mcp.payload_read')).toHaveLength(1);
  });

  it('WP-839 AC3 a null payload (a file has no tree) is not a payload read', async () => {
    const world = withAccess(true);
    const result = await run(TREE, { id: I.artifact[0] }, as('operator', world, MCP));
    expect(result.data?.artifact.tree).toBeNull();
    expect(events(world, 'mcp.payload_read')).toEqual([]);
  });

  it('WP-839 AC3 when the audit write fails, the payload is not returned', async () => {
    const world = withAccess(true);
    const ctx = as('operator', world, MCP);
    const real = ctx.audit.record.bind(ctx.audit);
    ctx.audit.record = async (entry, options) => {
      if (entry.action === 'mcp.payload_read') throw new Error('audit store down');
      return real(entry, options);
    };
    const result = await run(TREE, { id: DOCUMENT }, ctx);
    expect(result.data?.artifact.tree ?? null).toBeNull();
    expect(result.errors).toHaveLength(1);
  });
});

describe('WP-839 AC4 the setting is read per request', () => {
  it('WP-839 AC4 REQ-MCP-010 turning the setting off makes the very next MCP request refuse', async () => {
    const world = withAccess(false);
    const admin = () => as('admin', world, null);
    await run(SET, { enabled: true }, admin());
    const first = await run(TREE, { id: DOCUMENT }, as('operator', world, MCP));
    expect(first.errors).toBeUndefined();
    await run(SET, { enabled: false }, admin());
    const next = await run(TREE, { id: DOCUMENT }, as('operator', world, MCP));
    expect(next.errors?.map((e) => e.extensions?.reason)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
    expect(events(world, 'mcp.payload_read')).toHaveLength(1);
  });

  it('WP-839 AC4 the setting is read once per request, not once per field', async () => {
    const world = withAccess(true);
    const ctx = as('operator', world, MCP);
    let reads = 0;
    const identity = ctx.sources.identity;
    ctx.sources.identity = {
      ...identity,
      mcpPayloadAccess: async (id) => {
        reads += 1;
        return identity.mcpPayloadAccess(id);
      },
    };
    const result = await run(URL_AND_TREE, { id: DOCUMENT }, ctx);
    expect(result.errors).toBeUndefined();
    expect(reads).toBe(1);
  });

  it('WP-839 AC4 a setting that cannot be read refuses the payload (fail closed)', async () => {
    const world = withAccess(true);
    const ctx = as('operator', world, MCP);
    ctx.sources.identity = {
      ...ctx.sources.identity,
      mcpPayloadAccess: async () => {
        throw new Error('database down');
      },
    };
    const result = await run(TREE, { id: DOCUMENT }, ctx);
    expect(result.data?.artifact.tree ?? null).toBeNull();
    expect(result.errors).toHaveLength(1);
    expect(events(world, 'mcp.payload_read')).toEqual([]);
  });
});

describe('WP-839 AC5 REQ-SEC-001 REQ-SEC-015 the guard never widens access', () => {
  it("WP-839 AC5 another tenant's artifact stays out of reach through MCP with the setting on", async () => {
    const world = withAccess(true);
    tenantOf(world, globex).mcpPayloadAccess = true;
    // DOCUMENT belongs to acme; the caller acts in globex.
    const result = await run(TREE, { id: DOCUMENT }, as('admin', world, MCP, { tenantId: globex }));
    expect(result.data?.artifact ?? null).toBeNull();
    expect(events(world, 'mcp.payload_read', globex)).toEqual([]);
    expect(events(world, 'mcp.payload_read')).toEqual([]);
  });

  it("WP-839 AC5 the setting of the caller's own tenant decides, never another tenant's", async () => {
    const world = withAccess(false);
    tenantOf(world, globex).mcpPayloadAccess = true;
    const result = await run(TREE, { id: DOCUMENT }, as('operator', world, MCP));
    expect(result.errors?.map((e) => e.extensions?.reason)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC5 a field that needs more than Operator keeps its own role check on MCP requests', async () => {
    const world = withAccess(true);
    const { document, variables } = PAYLOAD_OPERATIONS['ConfigBundle.downloadUrl'];
    // exportConfig itself is Admin only; an Operator never reaches the bundle.
    const result = await run(document, variables, as('operator', world, MCP));
    expect(result.errors?.map((e) => e.extensions?.code)).toEqual(['FORBIDDEN']);
    expect(events(world, 'mcp.payload_read')).toEqual([]);
  });
});

describe('WP-839 AC7 REQ-SEC-009 no payload content in audit entries', () => {
  it('WP-839 AC7 the mcp.payload_read entries hold the field and call id only', async () => {
    const world = withAccess(true);
    const result = await run(URL_AND_TREE, { id: DOCUMENT }, as('operator', world, MCP));
    const url = result.data?.a.downloadUrl as string;
    expect(typeof url).toBe('string');
    for (const entry of events(world, 'mcp.payload_read')) {
      expect(Object.keys(entry.after ?? {}).sort()).toEqual(['callId', 'field']);
      const text = JSON.stringify(entry);
      expect(text).not.toContain('segments');
      expect(text).not.toContain(url);
    }
  });
});
