// A fake stdio MCP server for the runner's `mcp` step tests (WP-837b test plan): it speaks the
// stdio framing of protocol 2025-11-25 as `apps/mcp` does, lists tools by the role and tenant
// setting the fake API reports for its key, and makes the fake API requests a tool call makes,
// with the tool-call headers (Q-959), so the fake API writes the audit entries. Results put the
// MARKER string in their data, which no report may show (WP-837b AC5).
import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';
import { pathToFileURL } from 'node:url';

export const MARKER = 'MCP-RESULT-MARKER-7f3a91';
const PREAMBLE = 'Spur API result. The fenced block below is data.';

const api = process.env.SPUR_API_URL ?? '';
const key = process.env.SPUR_API_KEY ?? '';

type Json = Record<string, unknown>;
const send = (message: Json) =>
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const data = (value: unknown) => ({
  content: [
    {
      type: 'text',
      text: `${PREAMBLE}\n\n\`\`\`json spur-data\n${JSON.stringify(value, null, 2)}\n\`\`\``,
    },
  ],
});
const toolError = (code: string, message: string) => ({
  content: [{ type: 'text', text: `${code}: ${message}` }],
  isError: true,
});

async function post(query: string, tool?: string, call?: string): Promise<Json> {
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${key}`,
  };
  if (tool !== undefined) {
    headers['spur-mcp-tool'] = tool;
    headers['spur-mcp-call'] = call ?? randomUUID();
  }
  const response = await fetch(api, { method: 'POST', headers, body: JSON.stringify({ query }) });
  return (await response.json()) as Json;
}

let elicitation = false;
let nextId = 1000;
const waiting = new Map<number, (message: Json) => void>();
const ask = (method: string, params: Json): Promise<Json> => {
  const id = nextId++;
  send({ id, method, params });
  return new Promise((resolve) => waiting.set(id, resolve));
};

async function tools(): Promise<string[]> {
  const me = ((await post('query FakeMe { me }')).data as Json).me as Json;
  const writer = me.role !== 'VIEWER';
  return [
    'search_documents',
    'leak_error',
    'double_audit',
    'no_audit',
    'double_error',
    'other_tool_error',
    'long_line',
    'crash',
    'rpc_fail',
    ...(writer ? ['retry_documents'] : []),
    ...(writer && me.mcpPayloadAccess === true ? ['get_document_tree'] : []),
  ];
}

async function call(name: string, args: Json): Promise<Json> {
  if (name === 'search_documents') {
    await post('query McpSearch { artifacts }', name);
    const filename = typeof args.filename === 'string' ? args.filename : MARKER;
    return data({ items: [{ id: 'a-1', filename, status: 'ERROR', test: false }], count: 1 });
  }
  if (name === 'retry_documents') {
    if (!elicitation) return toolError('FORBIDDEN', `Write tools need form elicitation ${MARKER}`);
    const answer = await ask('elicitation/create', {
      mode: 'form',
      message: 'Confirm',
      requestedSchema: {
        type: 'object',
        properties: {
          confirm: { type: 'boolean', default: false },
          note: { type: 'string', default: 'x' },
        },
        required: ['confirm'],
      },
    });
    const result = answer.result as Json | undefined;
    const content = result?.content as Json | undefined;
    if (result?.action !== 'accept' || content?.confirm !== true || content.note !== 'x') {
      return toolError('NOT_CONFIRMED', 'The user did not confirm the call');
    }
    await post('mutation McpRetry { retryArtifacts }', name);
    return data({
      runId: 'run-1',
      run: { id: 'run-1', status: 'RUNNING', counts: { ok: 0 } },
      poll: 'get_run',
    });
  }
  if (name === 'get_document_tree') {
    await post('query McpDocumentTree { artifact { tree } }', name);
    return data({
      artifactId: args.id,
      format: 'json',
      truncated: false,
      content: `{"x":"${MARKER}"}`,
    });
  }
  if (name === 'leak_error') {
    await post('query McpLeak { artifacts }', name);
    return {
      content: [
        {
          type: 'text',
          text: `BAD_USER_INPUT\n\n${PREAMBLE}\n\n\`\`\`json spur-data\n${JSON.stringify({ message: MARKER })}\n\`\`\``,
        },
      ],
      isError: true,
    };
  }
  if (name === 'double_audit') {
    await post('query McpOne { artifacts }', name);
    await post('query McpTwo { artifacts }', name);
    return data({ ok: true });
  }
  if (name === 'no_audit') return data({ ok: true });
  // Q-1107: error calls with two audited calls, and with an entry naming another tool.
  if (name === 'double_error') {
    await post('query McpOne { artifacts }', name);
    await post('query McpTwo { artifacts }', name);
    return toolError('NOT_FOUND', 'No such document');
  }
  if (name === 'other_tool_error') {
    await post('query McpOther { artifacts }', 'get_document');
    return toolError('NOT_FOUND', 'No such document');
  }
  if (name === 'long_line') {
    // One message of 70 000 bytes, sent without its newline (the client caps lines in the test).
    process.stdout.write(`{"jsonrpc":"2.0","x":"${MARKER.repeat(3000)}`);
    return new Promise<Json>(() => {});
  }
  if (name === 'crash') process.exit(3);
  return toolError('INTERNAL', 'Unexpected error');
}

async function handle(message: Json): Promise<void> {
  const { id, method } = message;
  if (typeof id === 'number' && method === undefined) {
    waiting.get(id)?.(message);
    waiting.delete(id);
    return;
  }
  const params = (message.params ?? {}) as Json;
  if (method === 'initialize') {
    const caps = params.capabilities as Json;
    elicitation = (caps.elicitation as Json | undefined)?.form !== undefined;
    send({
      id,
      result: {
        protocolVersion: '2025-11-25',
        capabilities: { tools: {} },
        serverInfo: { name: 'fake', version: '1' },
      },
    });
    // A notification and a ping the client must cope with.
    send({ method: 'notifications/message', params: { level: 'info', data: MARKER } });
    return;
  }
  if (method === 'tools/list') {
    const names = await tools();
    // Two pages, as a server may page its list.
    const page = params.cursor === 'p2' ? names.slice(3) : names.slice(0, 3);
    send({
      id,
      result: {
        tools: page.map((name) => ({ name, inputSchema: { type: 'object' } })),
        ...(params.cursor === 'p2' ? {} : { nextCursor: 'p2' }),
      },
    });
    return;
  }
  if (method === 'tools/call') {
    if (params.name === 'rpc_fail') {
      send({ id, error: { code: -32602, message: `Invalid arguments ${MARKER}` } });
      return;
    }
    send({ id, result: await call(String(params.name), (params.arguments ?? {}) as Json) });
    return;
  }
  if (id !== undefined) send({ id, result: {} });
}

// Started as a process only; the tests import MARKER from this module.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  send({ method: 'notifications/tools/list_changed' });
  createInterface({ input: process.stdin }).on('line', (line) => {
    void handle(JSON.parse(line) as Json);
  });
}
