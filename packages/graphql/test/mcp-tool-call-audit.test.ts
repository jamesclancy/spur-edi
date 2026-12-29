import { randomUUID } from 'node:crypto';
import type { GraphQLError } from 'graphql';
import { describe, expect, it } from 'vitest';
import {
  MCP_TOOL_CALL_ACTION,
  memoryToolCallWriter,
  parseMcpCallHeaders,
  type ToolCallUpdate,
  toolCallEntryId,
  toolCallOperationName,
  toolCallOutcome,
  toolCallRow,
} from '../src/audit.ts';
import { emptyTenantData } from '../src/context.ts';
import { createMockWorld } from '../src/mocks/fixtures.ts';
import { fixedClock } from '../src/stub-context.ts';

const TENANT = '01940000-0000-7000-8000-000000000001';
const OTHER_TENANT = '01940000-0000-7000-8000-000000000002';
const ADA = '01940000-0000-7000-8000-000000000101';
const BOB = '01940000-0000-7000-8000-000000000102';

const headers = (values: Record<string, string>) => new Headers(values);

function refusal(values: Record<string, string>): GraphQLError {
  try {
    parseMcpCallHeaders(headers(values));
  } catch (error) {
    return error as GraphQLError;
  }
  throw new Error('expected a refusal');
}

const update = (over: Partial<ToolCallUpdate> = {}): ToolCallUpdate => ({
  tenantId: TENANT,
  actorId: ADA,
  call: { tool: 'search_documents', callId: '6f1c1c43-55a4-4c09-9d55-1a2b3c4d5e6f' },
  operation: 'SearchArtifacts',
  outcome: 'ok',
  at: new Date('2026-12-28T10:00:00Z'),
  ...over,
});

describe('WP-815 deliverable 1 REQ-MCP-008 tool-call headers', () => {
  it('AC4 REQ-MCP-008 no headers means no tool call', () => {
    expect(parseMcpCallHeaders(headers({}))).toBeNull();
  });

  it('AC1 REQ-MCP-008 both headers parse, the call id lower case', () => {
    const id = randomUUID();
    expect(
      parseMcpCallHeaders(
        headers({ 'Spur-Mcp-Tool': 'get_trace.v2', 'Spur-Mcp-Call': id.toUpperCase() }),
      ),
    ).toEqual({ tool: 'get_trace.v2', callId: id });
  });

  it('AC1 REQ-MCP-008 a 64-character tool name is accepted', () => {
    const tool = 'a'.repeat(64);
    expect(
      parseMcpCallHeaders(headers({ 'spur-mcp-tool': tool, 'spur-mcp-call': randomUUID() }))?.tool,
    ).toBe(tool);
  });

  it.each([
    ['only the tool', { 'spur-mcp-tool': 'list' }],
    ['only the call', { 'spur-mcp-call': randomUUID() }],
    ['upper case', { 'spur-mcp-tool': 'List', 'spur-mcp-call': randomUUID() }],
    ['a hyphen', { 'spur-mcp-tool': 'list-all', 'spur-mcp-call': randomUUID() }],
    ['65 characters', { 'spur-mcp-tool': 'a'.repeat(65), 'spur-mcp-call': randomUUID() }],
    ['JSON', { 'spur-mcp-tool': '{"after":1}', 'spur-mcp-call': randomUUID() }],
    ['an empty tool', { 'spur-mcp-tool': '', 'spur-mcp-call': randomUUID() }],
    ['a short call id', { 'spur-mcp-tool': 'list', 'spur-mcp-call': '1234' }],
    ['a call id with text', { 'spur-mcp-tool': 'list', 'spur-mcp-call': `${randomUUID()}x` }],
  ])('AC5 REQ-MCP-008 %s is refused with BAD_USER_INPUT and HTTP 400', (_, values) => {
    const error = refusal(values);
    expect(error.extensions).toMatchObject({ code: 'BAD_USER_INPUT', http: { status: 400 } });
    for (const value of Object.values(values)) {
      if (value.length > 4) expect(error.message).not.toContain(value);
    }
  });
});

describe('WP-815 deliverables 2 and 3 REQ-MCP-008 the entry', () => {
  it('AC2 REQ-SEC-001 the entry id is derived from tenant and call id', () => {
    const id = toolCallEntryId(TENANT, update().call.callId);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(toolCallEntryId(TENANT, update().call.callId.toUpperCase())).toBe(id);
    expect(toolCallEntryId(OTHER_TENANT, update().call.callId)).not.toBe(id);
  });

  it('AC3 REQ-MCP-008 Q-977 the image holds tool, operation and outcome only', () => {
    const first = toolCallRow(update(), false, fixedClock());
    expect(first.id).toBe(toolCallEntryId(TENANT, update().call.callId));
    expect(first.after).toEqual({
      tool: 'search_documents',
      operations: ['SearchArtifacts'],
      outcome: 'ok',
    });
    const later = toolCallRow(update({ outcome: 'NOT_FOUND' }), true, fixedClock());
    expect(later.id).not.toBe(first.id);
    expect(later.entityId).toBe(first.entityId);
    expect(later.after).toEqual({
      tool: 'search_documents',
      operations: ['SearchArtifacts'],
      outcome: 'NOT_FOUND',
      continuation: true,
    });
  });

  it('AC3 REQ-MCP-008 operation names and outcomes outside their shape are not stored', () => {
    expect(toolCallOperationName('Search Artifacts NAD+BY')).toBe('anonymous');
    expect(toolCallOperationName(null)).toBe('anonymous');
    expect(toolCallOperationName('A'.repeat(101))).toBe('anonymous');
    expect(toolCallOutcome('FORBIDDEN')).toBe('FORBIDDEN');
    expect(toolCallOutcome('ok')).toBe('ok');
    expect(toolCallOutcome('UNB+UNOA')).toBe('INTERNAL');
    expect(toolCallOutcome(42)).toBe('INTERNAL');
  });
});

describe('WP-815 AC2 memory tool-call writer', () => {
  const setup = () => {
    const world = createMockWorld();
    world.data = { [TENANT]: emptyTenantData(), [OTHER_TENANT]: emptyTenantData() };
    const writer = memoryToolCallWriter(world, fixedClock());
    const events = (t = TENANT) => world.data[t]?.auditEvents ?? [];
    return { writer, events };
  };

  it('AC2 REQ-MCP-008 Q-977 three requests of one call leave the entry and two continuation rows', async () => {
    const { writer, events } = setup();
    await writer.writeToolCall(update({ operation: 'A' }));
    await writer.writeToolCall(update({ operation: 'B' }));
    await writer.writeToolCall(update({ operation: 'C', outcome: 'NOT_FOUND' }));
    expect(events()).toHaveLength(3);
    expect(events()[0]).toMatchObject({
      id: toolCallEntryId(TENANT, update().call.callId),
      action: MCP_TOOL_CALL_ACTION,
      entityType: 'mcp_tool_call',
      entityId: update().call.callId,
      actorId: ADA,
      before: null,
      after: { tool: 'search_documents', operations: ['A'], outcome: 'ok' },
    });
    expect(events().map((e) => [e.entityId, e.action, e.after])).toEqual([
      [update().call.callId, MCP_TOOL_CALL_ACTION, expect.anything()],
      [
        update().call.callId,
        MCP_TOOL_CALL_ACTION,
        { tool: 'search_documents', operations: ['B'], outcome: 'ok', continuation: true },
      ],
      [
        update().call.callId,
        MCP_TOOL_CALL_ACTION,
        {
          tool: 'search_documents',
          operations: ['C'],
          outcome: 'NOT_FOUND',
          continuation: true,
        },
      ],
    ]);
  });

  it('AC2 REQ-SEC-001 Q-977 another actor reusing the call id never changes the first entry', async () => {
    const { writer, events } = setup();
    await writer.writeToolCall(update({ operation: 'A' }));
    await writer.writeToolCall(update({ actorId: BOB, operation: 'B', outcome: 'FORBIDDEN' }));
    expect(events().map((e) => [e.actorId, e.after])).toEqual([
      [ADA, { tool: 'search_documents', operations: ['A'], outcome: 'ok' }],
      [
        BOB,
        { tool: 'search_documents', operations: ['B'], outcome: 'FORBIDDEN', continuation: true },
      ],
    ]);
  });

  it('AC2 REQ-SEC-001 one call id in two tenants writes one entry in each', async () => {
    const { writer, events } = setup();
    await writer.writeToolCall(update());
    await writer.writeToolCall(update({ tenantId: OTHER_TENANT }));
    expect(events(TENANT)).toHaveLength(1);
    expect(events(OTHER_TENANT)).toHaveLength(1);
  });
});
