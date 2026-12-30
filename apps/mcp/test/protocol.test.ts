import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import {
  type JSONRPCMessage,
  LATEST_PROTOCOL_VERSION,
  SUPPORTED_PROTOCOL_VERSIONS,
} from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import { createSpurApiClient } from '../src/client.ts';
import {
  createSpurMcpServer,
  PINNED_PROTOCOL_VERSION,
  pinProtocolVersion,
  TOOL_NAMES,
} from '../src/server.ts';
import { API_URL, apiHarness, NOW } from './harness.ts';

// WP-816 AC2 (REQ-MCP-001): the session is served only after the client negotiated the pinned
// version. Raw JSON-RPC messages over an in-memory transport; the API harness records every request.

const DOC_ID = '01940000-0000-7000-8000-00000000dead';

async function session() {
  const h = apiHarness();
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createSpurMcpServer({
    client: createSpurApiClient({
      endpoint: API_URL,
      apiKey: h.keys.viewerByAdmin,
      fetch: h.fetch,
    }),
    clock: { now: () => NOW },
  });
  await server.connect(pinProtocolVersion(serverSide));
  const answers = new Map<string | number, Record<string, unknown>>();
  const waiting = new Map<string | number, (m: Record<string, unknown>) => void>();
  clientSide.onmessage = (message) => {
    const m = message as Record<string, unknown>;
    const id = m.id as string | number;
    answers.set(id, m);
    waiting.get(id)?.(m);
  };
  await clientSide.start();
  let next = 1;
  const request = (method: string, params?: unknown) => {
    const id = next++;
    return new Promise<Record<string, unknown>>((resolve) => {
      waiting.set(id, resolve);
      void clientSide.send({
        jsonrpc: '2.0',
        id,
        method,
        ...(params ? { params } : {}),
      } as JSONRPCMessage);
    });
  };
  const notify = (method: string) => clientSide.send({ jsonrpc: '2.0', method } as JSONRPCMessage);
  const send = (message: unknown) => clientSide.send(message as JSONRPCMessage);
  return { h, request, notify, send, answers };
}

const init = (protocolVersion?: unknown) => ({
  ...(protocolVersion === undefined ? {} : { protocolVersion }),
  capabilities: {},
  clientInfo: { name: 't', version: '1' },
});
const listTools = ['tools/list', undefined] as const;
const callTool = ['tools/call', { name: 'get_trace', arguments: { artifactId: DOC_ID } }] as const;
const NOT_INITIALISED = {
  code: -32600,
  message: `Session not initialised with protocol ${PINNED_PROTOCOL_VERSION}`,
};

const wrongVersions: [string, unknown][] = [
  ...SUPPORTED_PROTOCOL_VERSIONS.filter((v) => v !== PINNED_PROTOCOL_VERSION).map(
    (v): [string, unknown] => [`supported by the SDK: ${v}`, v],
  ),
  ['older', '2024-01-01'],
  ['newer', '2099-12-31'],
  ['malformed', 'latest'],
  ['a number', 20251125],
  ['missing', undefined],
];

describe('WP-816 protocol pin', () => {
  it('REQ-MCP-001 AC2 the SDK supports versions besides the pinned one, so the pin is tested against each', () => {
    expect(PINNED_PROTOCOL_VERSION).toBe(LATEST_PROTOCOL_VERSION);
    expect(SUPPORTED_PROTOCOL_VERSIONS.length).toBeGreaterThan(1);
  });

  it.each(wrongVersions)(
    'REQ-MCP-001 AC2 initialize with a version %s is refused and the session stays refused',
    async (_, version) => {
      const s = await session();
      const answer = await s.request('initialize', init(version));
      expect(answer).toMatchObject({
        error: {
          code: -32602,
          message: 'Unsupported protocol version',
          data: { supported: [PINNED_PROTOCOL_VERSION], requested: version ?? null },
        },
      });
      expect(answer).not.toHaveProperty('result');
      await s.notify('notifications/initialized');
      expect(await s.request(...listTools)).toMatchObject({ error: NOT_INITIALISED });
      expect(await s.request(...callTool)).toMatchObject({ error: NOT_INITIALISED });
      // A retry with the pinned version does not reopen a refused session.
      expect(await s.request('initialize', init(PINNED_PROTOCOL_VERSION))).toMatchObject({
        error: { code: -32600 },
      });
      expect(await s.request(...listTools)).toMatchObject({ error: NOT_INITIALISED });
      expect(await s.request('ping')).toMatchObject({ result: {} });
      expect(s.h.sent).toEqual([]);
    },
  );

  it('REQ-MCP-001 AC2 a client that skips initialize gets no tools and causes no API request', async () => {
    const s = await session();
    expect(await s.request(...listTools)).toMatchObject({ error: NOT_INITIALISED });
    expect(await s.request(...callTool)).toMatchObject({ error: NOT_INITIALISED });
    await s.notify('notifications/initialized');
    expect(await s.request(...callTool)).toMatchObject({ error: NOT_INITIALISED });
    expect(await s.request('ping')).toMatchObject({ result: {} });
    expect(s.h.sent).toEqual([]);
  });

  it('REQ-MCP-001 AC2 tools wait for the initialized notification after a pinned initialize', async () => {
    const s = await session();
    const answer = await s.request('initialize', init(PINNED_PROTOCOL_VERSION));
    expect(answer).toMatchObject({ result: { protocolVersion: PINNED_PROTOCOL_VERSION } });
    expect(await s.request(...callTool)).toMatchObject({ error: NOT_INITIALISED });
    expect(s.h.sent).toEqual([]);
    await s.notify('notifications/initialized');
    const tools = await s.request(...listTools);
    expect((tools.result as { tools: unknown[] }).tools).toHaveLength(TOOL_NAMES.length);
    expect(await s.request(...callTool)).toMatchObject({ result: { isError: true } });
    // WP-818, CR-115: tools/list first reads the key's role (`me { role }`), then the call.
    expect(s.h.sent.map((r) => r.body.operationName)).toEqual(['McpMe', 'McpGetTrace']);
    expect(await s.request('initialize', init(PINNED_PROTOCOL_VERSION))).toMatchObject({
      error: { code: -32600, message: 'The session is already initialised' },
    });
  });

  it('REQ-MCP-001 AC2 a batch is never served: each request in it is refused', async () => {
    const s = await session();
    await s.send([
      { jsonrpc: '2.0', id: 'a', method: 'initialize', params: init(PINNED_PROTOCOL_VERSION) },
      { jsonrpc: '2.0', method: 'notifications/initialized' },
      { jsonrpc: '2.0', id: 'b', method: 'tools/call', params: callTool[1] },
    ]);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(s.answers.get('a')).toMatchObject({ error: NOT_INITIALISED });
    expect(s.answers.get('b')).toMatchObject({ error: NOT_INITIALISED });
    expect(await s.request(...listTools)).toMatchObject({ error: NOT_INITIALISED });
    expect(s.h.sent).toEqual([]);
  });
});
