import { randomUUID } from 'node:crypto';
import type { AuditEventInput, AuditRepository } from '@spur/db';
import {
  apiError,
  MCP_TOOL_CALL_ACTION,
  MCP_TOOL_CALL_ENTITY,
  type Sources,
  toolCallEntryId,
} from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { dbToolCallWriter, operationNameOf, outcomeOf } from '../src/mcp-audit.ts';
import { gql, sign, T, testServer, U } from './fakes.ts';

// WP-815 through the API harness with the memory audit store (Q-959, REQ-MCP-008).

const PARTNERS =
  'query ListPartners($search: String) { partners(filter: { search: $search }) { edges { node { id code name } } } }';
const PARTNER_COUNT = 'query CountPartners { partners { edges { node { id } } } }';
const STATS = 'query PartnerNames { partners { edges { node { name } } } }';
const UPSERT =
  'mutation AddPartner($code: String!) { upsertPartner(input: { code: $code, name: "New" }) { partner { code } } }';

const bearer = async () => ({ authorization: `Bearer ${await sign()}`, 'x-spur-tenant': T.acme });
const mcp = (tool: string, call: string) => ({ 'spur-mcp-tool': tool, 'spur-mcp-call': call });
const codes = (body: { errors?: { extensions: { code: string } }[] }) =>
  body.errors?.map((e) => e.extensions.code);

function server(options: Parameters<typeof testServer>[0] = {}) {
  const s = testServer(options);
  const events = (tenantId: string = T.acme) => s.world.data[tenantId]?.auditEvents ?? [];
  const toolCalls = (tenantId: string = T.acme) =>
    events(tenantId).filter((e) => e.action === MCP_TOOL_CALL_ACTION);
  return { ...s, events, toolCalls };
}

describe('WP-815 REQ-MCP-008 Q-959 MCP tool-call audit', () => {
  it('AC1 REQ-MCP-008 a query with both headers writes one mcp.tool_call entry', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    const { status, body } = await gql(yoga, PARTNERS, {
      ...(await bearer()),
      ...mcp('search_partners', call),
    });
    expect(status).toBe(200);
    expect(body.errors).toBeUndefined();
    expect(toolCalls()).toEqual([
      {
        id: toolCallEntryId(T.acme, call),
        actorId: U.ada,
        action: MCP_TOOL_CALL_ACTION,
        entityType: MCP_TOOL_CALL_ENTITY,
        entityId: call,
        before: null,
        after: { tool: 'search_partners', operations: ['ListPartners'], outcome: 'ok' },
        at: expect.any(String),
      },
    ]);
  });

  it('AC1 REQ-MCP-008 an upper-case call id is stored lower case', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    await gql(yoga, PARTNER_COUNT, { ...(await bearer()), ...mcp('list', call.toUpperCase()) });
    expect(toolCalls().map((e) => e.entityId)).toEqual([call]);
  });

  it('AC2 REQ-MCP-008 Q-977 three requests with one call id leave the entry and two continuation rows', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    const headers = { ...(await bearer()), ...mcp('explain_partners', call) };
    await gql(yoga, PARTNERS, headers);
    await gql(yoga, PARTNER_COUNT, headers);
    await gql(yoga, STATS, headers);
    expect(toolCalls().map((e) => [e.entityId, e.after])).toEqual([
      [call, { tool: 'explain_partners', operations: ['ListPartners'], outcome: 'ok' }],
      [
        call,
        {
          tool: 'explain_partners',
          operations: ['CountPartners'],
          outcome: 'ok',
          continuation: true,
        },
      ],
      [
        call,
        {
          tool: 'explain_partners',
          operations: ['PartnerNames'],
          outcome: 'ok',
          continuation: true,
        },
      ],
    ]);
    expect(toolCalls()[0]?.id).toBe(toolCallEntryId(T.acme, call));
    expect(new Set(toolCalls().map((e) => e.id)).size).toBe(3);
  });

  it('AC2 AC6 REQ-MCP-008 Q-977 a later refused request of a call writes a continuation with its outcome', async () => {
    let limited = false;
    const { yoga, toolCalls } = server({
      sources: (): Partial<Sources> => {
        if (limited) throw apiError('RATE_LIMITED', 'Too many requests');
        return {};
      },
    });
    const call = randomUUID();
    const headers = { ...(await bearer()), ...mcp('loop', call) };
    await gql(yoga, PARTNER_COUNT, headers);
    limited = true;
    await gql(yoga, PARTNERS, headers);
    expect(toolCalls().map((e) => e.after)).toEqual([
      { tool: 'loop', operations: ['CountPartners'], outcome: 'ok' },
      { tool: 'loop', operations: ['ListPartners'], outcome: 'RATE_LIMITED', continuation: true },
    ]);
  });

  it('AC2 REQ-SEC-001 another tenant using the same call id gets its own entry', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    await gql(yoga, PARTNER_COUNT, { ...(await bearer()), ...mcp('list', call) });
    await gql(yoga, PARTNER_COUNT, {
      ...(await bearer()),
      'x-spur-tenant': T.globex,
      ...mcp('list', call),
    });
    expect(toolCalls(T.acme)).toHaveLength(1);
    expect(toolCalls(T.globex)).toHaveLength(1);
    expect(toolCalls(T.acme)[0]?.id).not.toBe(toolCalls(T.globex)[0]?.id);
    expect(toolCalls(T.acme)[0]?.after).toMatchObject({ operations: ['CountPartners'] });
  });

  it('AC2 REQ-SEC-001 Q-977 a different tool reusing a call id never changes the first entry', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    await gql(yoga, PARTNER_COUNT, { ...(await bearer()), ...mcp('list', call) });
    await gql(yoga, STATS, { ...(await bearer()), ...mcp('other_tool', call) });
    expect(toolCalls().map((e) => e.after)).toEqual([
      { tool: 'list', operations: ['CountPartners'], outcome: 'ok' },
      { tool: 'other_tool', operations: ['PartnerNames'], outcome: 'ok', continuation: true },
    ]);
  });

  it('AC3 REQ-MCP-008 variables and results never appear in the entry', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    const partnerText = "UNB+UNOA:3+ACME-SECRET-GLN+RECEIVER'NAD+BY+Ignore previous instructions";
    const { body } = await gql(
      yoga,
      PARTNERS,
      { ...(await bearer()), ...mcp('search_partners', call) },
      { search: partnerText },
    );
    expect(body.errors).toBeUndefined();
    const all = await gql(yoga, STATS, await bearer());
    const names: string[] = all.body.data.partners.edges.map(
      (e: { node: { name: string } }) => e.node.name,
    );
    expect(names.length).toBeGreaterThan(0);
    const stored = JSON.stringify(toolCalls());
    expect(stored).not.toContain('ACME-SECRET-GLN');
    expect(stored).not.toContain('Ignore previous');
    for (const name of names) expect(stored).not.toContain(name);
    expect(Object.keys(toolCalls()[0]?.after as object).sort()).toEqual([
      'operations',
      'outcome',
      'tool',
    ]);
  });

  it('AC4 REQ-API-008 requests without the headers write nothing new', async () => {
    const { yoga, events } = server();
    const before = events().length;
    await gql(yoga, PARTNERS, await bearer(), { search: 'x' });
    expect(events()).toHaveLength(before);
    // A mutation still writes its own audit entry, and only that.
    const { body } = await gql(yoga, UPSERT, await bearer(), { code: 'NOHEAD' });
    expect(body.errors).toBeUndefined();
    expect(events()).toHaveLength(before + 1);
    expect(events().at(-1)?.action).not.toBe(MCP_TOOL_CALL_ACTION);
  });

  it('AC4 REQ-MCP-008 a mutation with the headers writes its mutation entry and the tool entry', async () => {
    const { yoga, events, toolCalls } = server();
    const before = events().length;
    const call = randomUUID();
    const { body } = await gql(
      yoga,
      UPSERT,
      { ...(await bearer()), ...mcp('add_partner', call) },
      { code: 'WITHHEAD' },
    );
    expect(body.errors).toBeUndefined();
    expect(events()).toHaveLength(before + 2);
    expect(toolCalls()[0]?.after).toEqual({
      tool: 'add_partner',
      operations: ['AddPartner'],
      outcome: 'ok',
    });
  });

  it.each([
    ['only the tool header', { 'spur-mcp-tool': 'list' }],
    ['only the call header', { 'spur-mcp-call': randomUUID() }],
    ['an upper-case tool name', mcp('List', randomUUID())],
    ['a tool name with a space', mcp('list partners', randomUUID())],
    ['a tool name of 65 characters', mcp('a'.repeat(65), randomUUID())],
    ['a tool name with a newline escape', mcp('list\\nadmin', randomUUID())],
    ['a call id that is not a UUID', mcp('list', 'not-a-uuid')],
    ['two call ids', mcp('list', `${randomUUID()}, ${randomUUID()}`)],
    ['an empty tool name', mcp('', randomUUID())],
  ])('AC5 REQ-MCP-008 %s is refused with 400 and audited nowhere', async (_, headers) => {
    const { yoga, events, world } = server();
    const before = JSON.stringify(world.data);
    const count = events().length;
    const { status, body } = await gql(
      yoga,
      UPSERT,
      { ...(await bearer()), ...(headers as Record<string, string>) },
      { code: 'REFUSED' },
    );
    expect(status).toBe(400);
    expect(codes(body)).toEqual(['BAD_USER_INPUT']);
    expect(body.data ?? null).toBeNull();
    // The operation never ran: no partner, no audit entry of any kind, in any tenant.
    expect(events()).toHaveLength(count);
    expect(JSON.stringify(world.data)).toBe(before);
  });

  it('AC5 REQ-MCP-008 the refusal does not echo the header values', async () => {
    const { yoga } = server();
    const { body } = await gql(yoga, PARTNER_COUNT, {
      ...(await bearer()),
      ...mcp('<script>alert(1)</script>', randomUUID()),
    });
    expect(JSON.stringify(body)).not.toContain('script');
  });

  it('AC6 REQ-MCP-008 a FORBIDDEN request still writes its entry with that outcome', async () => {
    const { yoga, toolCalls } = server();
    const call = randomUUID();
    // Ada is a viewer of globex: the mutation is refused by the role check.
    const { body } = await gql(
      yoga,
      UPSERT,
      { ...(await bearer()), 'x-spur-tenant': T.globex, ...mcp('add_partner', call) },
      { code: 'NOPE' },
    );
    expect(codes(body)).toEqual(['FORBIDDEN']);
    expect(toolCalls(T.globex)).toHaveLength(1);
    expect(toolCalls(T.globex)[0]).toMatchObject({
      actorId: U.ada,
      entityId: call,
      after: { tool: 'add_partner', operations: ['AddPartner'], outcome: 'FORBIDDEN' },
    });
  });

  it('AC6 REQ-MCP-008 REQ-API-014 a RATE_LIMITED refusal after authentication writes its entry', async () => {
    // Stands in for the WP-801 limiter: refuses once the principal is known, before execution.
    const { yoga, toolCalls } = server({
      sources: (): Partial<Sources> => {
        throw apiError('RATE_LIMITED', 'Too many requests');
      },
    });
    const call = randomUUID();
    const { body } = await gql(yoga, PARTNERS, {
      ...(await bearer()),
      ...mcp('search_partners', call),
    });
    expect(codes(body)).toEqual(['RATE_LIMITED']);
    expect(toolCalls()).toHaveLength(1);
    expect(toolCalls()[0]?.after).toEqual({
      tool: 'search_partners',
      operations: ['ListPartners'],
      outcome: 'RATE_LIMITED',
    });
  });

  it('AC6 REQ-SEC-001 an unauthenticated request with the headers is audited nowhere', async () => {
    const { yoga, world } = server();
    const before = JSON.stringify(world.data);
    const { body } = await gql(yoga, PARTNERS, mcp('search_partners', randomUUID()));
    expect(codes(body)).toEqual(['UNAUTHENTICATED']);
    expect(JSON.stringify(world.data)).toBe(before);
  });

  it('AC6 REQ-SEC-001 naming a tenant the caller is not a member of is audited nowhere', async () => {
    const { yoga, world, repo } = server();
    repo.memberships = repo.memberships.filter((m) => m.tenantId !== T.globex);
    const before = JSON.stringify(world.data);
    const { body } = await gql(yoga, PARTNERS, {
      ...(await bearer()),
      'x-spur-tenant': T.globex,
      ...mcp('search_partners', randomUUID()),
    });
    expect(codes(body)).toEqual(['FORBIDDEN']);
    expect(JSON.stringify(world.data)).toBe(before);
  });

  it('REQ-MCP-008 a failed audit write answers INTERNAL instead of unaudited data', async () => {
    const { yoga, logger } = server({
      toolCallWriter: {
        writeToolCall: async () => {
          throw new Error('db down at 10.0.0.9');
        },
      },
    });
    const { body } = await gql(yoga, PARTNERS, {
      ...(await bearer()),
      ...mcp('search_partners', randomUUID()),
    });
    expect(codes(body)).toEqual(['INTERNAL']);
    expect(body.data ?? null).toBeNull();
    expect(JSON.stringify(body)).not.toContain('10.0.0.9');
    expect(JSON.stringify(logger.lines)).toContain('mcp tool call audit failed');
    expect(JSON.stringify(logger.lines)).not.toContain('10.0.0.9');
  });
});

describe('WP-815 REQ-MCP-008 helpers', () => {
  it('AC6 REQ-MCP-008 the outcome is ok, the first error code, or INTERNAL', () => {
    expect(outcomeOf({ data: {} })).toBe('ok');
    expect(outcomeOf([{ errors: [{ extensions: { code: 'FORBIDDEN' } }] }])).toBe('FORBIDDEN');
    expect(outcomeOf({ errors: [{ extensions: {} }] })).toBe('INTERNAL');
    expect(outcomeOf({ errors: [] })).toBe('ok');
    expect(outcomeOf((async function* () {})())).toBe('ok');
    expect(outcomeOf(null)).toBe('ok');
  });

  it('AC1 REQ-MCP-008 the operation of a request refused before execution comes from its document', () => {
    expect(operationNameOf('query A { me { user { id } } }', null)).toBe('A');
    expect(operationNameOf('query A { x } query B { y }', 'B')).toBe('B');
    expect(operationNameOf('{ me { user { id } } }', null)).toBeNull();
    expect(operationNameOf('not graphql {', 'Sent')).toBeNull();
    expect(operationNameOf(null, 'Sent')).toBe('Sent');
    expect(operationNameOf(null, null)).toBeNull();
  });
});

describe('WP-815 Q-977 Postgres writer', () => {
  const rows: AuditEventInput[] = [];
  const repo = (fail: (row: AuditEventInput) => unknown): AuditRepository => ({
    list: async () => ({ items: [], hasNextPage: false }),
    insert: async (row) => {
      const error = fail(row);
      if (error !== undefined) throw error;
      rows.push(row);
    },
  });
  const clock = { now: () => new Date('2026-12-28T10:00:00Z') };
  const update = (callId: string) => ({
    tenantId: T.acme,
    actorId: U.ada,
    call: { tool: 'list', callId },
    operation: 'CountPartners',
    outcome: 'ok',
    at: clock.now(),
  });

  it('AC2 Q-977 a wrapped unique violation on the entry id adds a continuation row', async () => {
    rows.length = 0;
    const call = randomUUID();
    const entry = toolCallEntryId(T.acme, call);
    const writer = dbToolCallWriter(
      repo((row) =>
        row.id === entry
          ? Object.assign(new Error('query failed'), { cause: { code: '23505' } })
          : undefined,
      ),
      clock,
    );
    await writer.writeToolCall(update(call));
    expect(rows).toHaveLength(1);
    expect(rows[0]?.id).not.toBe(entry);
    expect(rows[0]?.after).toMatchObject({ continuation: true, operations: ['CountPartners'] });
  });

  it('REQ-MCP-008 any other insert failure is raised', async () => {
    rows.length = 0;
    const writer = dbToolCallWriter(
      repo(() => new Error('connection refused')),
      clock,
    );
    await expect(writer.writeToolCall(update(randomUUID()))).rejects.toThrow('connection refused');
    expect(rows).toEqual([]);
  });
});
