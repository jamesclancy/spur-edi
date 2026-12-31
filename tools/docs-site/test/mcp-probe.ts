// WP-914: the MCP server's own manifest, as a client sees it. The real server (`apps/mcp`) is
// connected in process to a fake API that answers only the two questions the server asks before it
// lists tools: the caller's role (`McpMe`) and the tenant's payload setting (`McpPayloadAccess`).
// Every other request is recorded by its tool header and refused, so nothing is read or written.
// What a tool needs is then observed, not copied: the lowest role it is listed for, whether it is
// listed only with payload access on, whether it is offered by the hosted server, and whether a
// call asks the human first (MCP elicitation).
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { createSpurApiClient, type Fetch, MCP_TOOL_HEADER } from '@spur/mcp/src/client.ts';
import { createSpurMcpServer, pinProtocolVersion } from '@spur/mcp/src/server.ts';
import type { Role } from './access-sources.ts';

const API_URL = new URL('https://api.example.com/graphql');
const EXAMPLE_KEY = 'spur_EXAMPLE_not_a_real_key';

export interface ProbeOptions {
  /** The caller's effective role, or null for none. */
  role: Role | null;
  /** The tenant's `mcpPayloadAccess` setting. */
  payloadAccess: boolean;
  mode: 'stdio' | 'hosted';
}

export interface Probe {
  client: Client;
  /** The tool header of every request a tool call sent to the API. */
  toolRequests: string[];
  /** The tools whose call asked the human to confirm. */
  confirmations: string[];
  /** The tool being called, so the confirmation can be put down to it. */
  current: { tool: string };
  close: () => Promise<void>;
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } });

/** A connected client of the real server, over a fake API that knows only the caller. */
export async function probe(options: ProbeOptions): Promise<Probe> {
  const { role, payloadAccess, mode } = options;
  const toolRequests: string[] = [];
  const confirmations: string[] = [];
  const fetch: Fetch = async (_url, init) => {
    const body = JSON.parse(String(init.body)) as { operationName?: string };
    const tool = new Headers(init.headers).get(MCP_TOOL_HEADER);
    if (tool !== null) {
      toolRequests.push(tool);
      return json({ errors: [{ message: 'Not found', extensions: { code: 'NOT_FOUND' } }] });
    }
    if (body.operationName === 'McpMe') return json({ data: { me: { role } } });
    if (body.operationName === 'McpPayloadAccess') {
      const memberships =
        role === null ? [] : [{ role, tenant: { mcpPayloadAccess: payloadAccess } }];
      return json({ data: { me: { role, memberships } } });
    }
    throw new Error(`unexpected request ${body.operationName}`);
  };
  const root = mkdtempSync(join(tmpdir(), 'docs-mcp-root-'));
  const server = createSpurMcpServer({
    client: createSpurApiClient({ endpoint: API_URL, apiKey: EXAMPLE_KEY, fetch }),
    clock: { now: () => new Date('2026-12-21T09:00:00Z') },
    mode,
    root,
    log: () => {},
  });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(pinProtocolVersion(serverSide));
  const client = new Client(
    { name: 'spur-docs-probe', version: '1.0.0' },
    { capabilities: { elicitation: { form: {} } } },
  );
  const current = { tool: '' };
  client.setRequestHandler(ElicitRequestSchema, async () => {
    confirmations.push(current.tool);
    return { action: 'decline' };
  });
  await client.connect(clientSide);
  return {
    client,
    toolRequests,
    confirmations,
    current,
    close: async () => {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** The tools a caller is offered. */
export async function listedTools(options: ProbeOptions): Promise<string[]> {
  const p = await probe(options);
  try {
    return (await p.client.listTools()).tools.map((t) => t.name);
  } finally {
    await p.close();
  }
}

/** The resource URIs and URI templates a caller is offered. */
export async function listedResources(options: ProbeOptions): Promise<string[]> {
  const p = await probe(options);
  try {
    const fixed = (await p.client.listResources()).resources.map((r) => r.uri);
    const templates = (await p.client.listResourceTemplates()).resourceTemplates.map(
      (r) => r.uriTemplate,
    );
    return [...fixed, ...templates];
  } finally {
    await p.close();
  }
}

type JsonSchema = {
  type?: string | string[];
  format?: string;
  enum?: unknown[];
  minimum?: number;
  items?: JsonSchema;
  properties?: Record<string, JsonSchema>;
  required?: string[];
  anyOf?: JsonSchema[];
};

/** The smallest valid value of a tool input schema: required properties only. */
export function minimalValue(schema: JsonSchema): unknown {
  if (schema.enum !== undefined) return schema.enum[0];
  if (schema.anyOf !== undefined) return minimalValue(schema.anyOf[0] as JsonSchema);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  switch (type) {
    case 'string':
      return schema.format === 'uuid' ? '01941e00-1111-7222-8333-444455556666' : 'example';
    case 'integer':
    case 'number':
      return schema.minimum ?? 1;
    case 'boolean':
      return false;
    case 'array':
      return [minimalValue(schema.items ?? { type: 'string' })];
    default:
      return Object.fromEntries(
        (schema.required ?? []).map((key) => [
          key,
          minimalValue(schema.properties?.[key] ?? { type: 'string' }),
        ]),
      );
  }
}

export interface CallOutcome {
  /** The call asked the human to confirm before it did anything. */
  confirmed: boolean;
  /** The call reached the tool: it asked, sent its request, or ran locally. */
  ran: boolean;
}

/** Calls each listed tool once with minimal valid input, as an Admin with payload access on. */
export async function callEveryTool(): Promise<Map<string, CallOutcome>> {
  const p = await probe({ role: 'ADMIN', payloadAccess: true, mode: 'stdio' });
  try {
    const outcomes = new Map<string, CallOutcome>();
    for (const tool of (await p.client.listTools()).tools) {
      p.current.tool = tool.name;
      const sentBefore = p.toolRequests.length;
      const result = await p.client.callTool({
        name: tool.name,
        arguments: minimalValue(tool.inputSchema as JsonSchema) as Record<string, unknown>,
      });
      const text = JSON.stringify(result.content);
      const confirmed = p.confirmations.includes(tool.name);
      const sent = p.toolRequests.slice(sentBefore).includes(tool.name);
      const invalid = /Input validation error|Invalid arguments/i.test(text);
      outcomes.set(tool.name, { confirmed, ran: confirmed || sent || !invalid });
    }
    return outcomes;
  } finally {
    await p.close();
  }
}
