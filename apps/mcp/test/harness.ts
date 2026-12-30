import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type ElicitRequest,
  ElicitRequestSchema,
  type ElicitResult,
} from '@modelcontextprotocol/sdk/types.js';
import type { ToolCallAuditWriter } from '@spur/graphql';
import type { RateLimiter } from '../../api/src/rate-limit.ts';
import { KEY_IDS, NOW, T, testServer } from '../../api/test/fakes.ts';
import { createSpurApiClient, type Fetch } from '../src/client.ts';
import { createSpurMcpServer, pinProtocolVersion, type SpurMcpDeps } from '../src/server.ts';

// The API's own test harness (apps/api/test/fakes.ts) in production mode, so it answers only
// persisted documents, with the committed MCP manifest loaded beside the fixture manifest. The MCP
// server reaches it through a recording fetch; an in-memory MCP client drives the server.

export const MCP_MANIFEST = fileURLToPath(new URL('../persisted-documents.json', import.meta.url));
export const API_URL = new URL('http://127.0.0.1:4000/graphql');
export { NOW, T };

export interface SentRequest {
  body: Record<string, unknown>;
  headers: Headers;
}

export type ToolCallUpdate = Parameters<ToolCallAuditWriter['writeToolCall']>[0];

export function apiHarness(
  options: { rateLimiter?: RateLimiter } & Pick<
    NonNullable<Parameters<typeof testServer>[0]>,
    'authenticator' | 'repo' | 'mcpClientIds' | 'documents'
  > = {},
) {
  const { rateLimiter, ...rest } = options;
  const audit: ToolCallUpdate[] = [];
  const api = testServer({
    ...rest,
    production: true,
    manifests: [MCP_MANIFEST],
    toolCallWriter: {
      async writeToolCall(update) {
        audit.push(update);
      },
    },
    ...(rateLimiter ? { rateLimiter } : {}),
  });
  const sent: SentRequest[] = [];
  const fetch: Fetch = async (input, init) => {
    sent.push({
      body: JSON.parse(String(init.body)) as Record<string, unknown>,
      headers: new Headers(init.headers),
    });
    return api.yoga.fetch(input, init);
  };
  return { ...api, audit, sent, fetch, keys: api.repo.rawKeys };
}

/** WP-818: the harness's viewer key turned into an `operator` key (Ada is admin, Q-071). */
export function operatorKey(h: ReturnType<typeof apiHarness>): string {
  const key = h.repo.keys.find((k) => k.id === KEY_IDS.viewerByAdmin);
  if (key === undefined) throw new Error('fixture key missing');
  key.scopes = ['operator'];
  return h.keys.viewerByAdmin;
}

/** The operation names of the requests sent, in order. */
export const operations = (sent: readonly SentRequest[]) => sent.map((r) => r.body.operationName);

/** A client's answer to each elicitation; with one, the client declares form elicitation. */
export type Elicit = (params: ElicitRequest['params']) => Promise<ElicitResult>;

/** An MCP client connected in process to a server whose API client uses `fetch` and `apiKey`. */
export async function connect(
  fetch: Fetch,
  apiKey: string,
  options: Pick<SpurMcpDeps, 'mode' | 'root' | 'log' | 'blobs'> & {
    elicit?: Elicit;
    timeoutMs?: number;
  } = {},
) {
  const { elicit, timeoutMs, ...deps } = options;
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createSpurMcpServer({
    client: createSpurApiClient({
      endpoint: API_URL,
      apiKey,
      fetch,
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    }),
    clock: { now: () => NOW },
    ...deps,
  });
  await server.connect(pinProtocolVersion(serverSide));
  const client = new Client(
    { name: 'spur-test', version: '1.0.0' },
    elicit ? { capabilities: { elicitation: { form: {} } } } : {},
  );
  if (elicit) client.setRequestHandler(ElicitRequestSchema, (request) => elicit(request.params));
  await client.connect(clientSide);
  return client;
}

/** The JSON inside a result's data block. */
export function dataOf(result: unknown): Record<string, unknown> {
  const match = /```json spur-data\n([\s\S]*)\n```$/.exec(textOf(result));
  if (match?.[1] === undefined) throw new Error('no data block');
  return JSON.parse(match[1]) as Record<string, unknown>;
}

/** The text of a tool result's only content item. */
export function textOf(result: unknown): string {
  const content = (result as { content?: { type: string; text?: string }[] }).content ?? [];
  if (content.length !== 1 || content[0]?.type !== 'text')
    throw new Error('expected one text item');
  return content[0].text ?? '';
}
