import { spawn } from 'node:child_process';
import { cpSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { LATEST_PROTOCOL_VERSION } from '@modelcontextprotocol/sdk/types.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_TOOL_NAMES, PINNED_PROTOCOL_VERSION, TOOL_NAMES } from '../src/server.ts';
import { apiHarness } from './harness.ts';

// WP-816 AC2: `spur-mcp` as a child process over stdio, as an MCP client starts it, with the API
// test harness served over HTTP on a random loopback port.

const DOC_ID = '01940000-0000-7000-8000-00000000dead';
const BIN = fileURLToPath(new URL('../src/bin.ts', import.meta.url));
const h = apiHarness();
const key = h.keys.viewerByAdmin;
let http: Server;
let apiUrl: string;
/** HTTP requests the API received from the child processes. */
let apiRequests = 0;

beforeAll(async () => {
  http = createServer((req, res) => {
    apiRequests++;
    return h.yoga(req, res);
  });
  await new Promise<void>((done) => http.listen(0, '127.0.0.1', done));
  apiUrl = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
});
afterAll(() => new Promise<void>((done) => http.close(() => done())));

/** Runs bin.ts with `env`, writes `input` lines and collects output until it exits or `until`. */
function run(env: Record<string, string>, input: string[], until?: (out: string) => boolean) {
  const child = spawn(process.execPath, [BIN], {
    env: { PATH: process.env.PATH ?? '', ...env },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  return new Promise<{ code: number | null; stdout: string; stderr: string }>((resolve) => {
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString();
      if (until?.(stdout)) child.stdin.end();
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
    for (const line of input) child.stdin.write(`${line}\n`);
    if (until === undefined) child.stdin.end();
  });
}

const initialize = (protocolVersion: string) =>
  JSON.stringify({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 't', version: '1' } },
  });

describe('WP-816 stdio server', () => {
  it('REQ-MCP-001 AC2 the pinned version is one the SDK implements', () => {
    expect(PINNED_PROTOCOL_VERSION).toBe(LATEST_PROTOCOL_VERSION);
  });

  it('REQ-MCP-001 AC2 a client initialises over stdio with the pinned version and lists exactly the API tools', async () => {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      env: { PATH: process.env.PATH ?? '', SPUR_API_URL: apiUrl, SPUR_API_KEY: key },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const client = new Client({ name: 'spur-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      expect(client.getServerVersion()?.name).toBe('spur-mcp');
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
      // One call end to end: stdio, HTTP, the production-mode API and its audit.
      const result = await client.callTool({
        name: 'get_trace',
        arguments: { artifactId: '01940000-0000-7000-8000-00000000dead' },
      });
      expect(result.isError).toBe(true);
      expect(h.audit.at(-1)).toMatchObject({ call: { tool: 'get_trace' }, outcome: 'NOT_FOUND' });
    } finally {
      await client.close();
    }
    expect(stderr).not.toContain(key);
  });

  it('REQ-MCP-001 WP-817 AC5 AC6 with SPUR_MCP_ROOT the stdio server offers the local tools and logs each call', async () => {
    const root = mkdtempSync(join(tmpdir(), 'b817-stdio-'));
    cpSync(
      fileURLToPath(
        new URL(
          '../../../packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml',
          import.meta.url,
        ),
      ),
      join(root, 'demo-grammar.yaml'),
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [BIN],
      env: {
        PATH: process.env.PATH ?? '',
        SPUR_API_URL: apiUrl,
        SPUR_API_KEY: key,
        SPUR_MCP_ROOT: root,
      },
      stderr: 'pipe',
    });
    let stderr = '';
    transport.stderr?.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const client = new Client({ name: 'spur-test', version: '1.0.0' });
    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES, ...LOCAL_TOOL_NAMES].sort());
      const before = apiRequests;
      const result = await client.callTool({
        name: 'validate_grammar_file',
        arguments: { path: 'demo-grammar.yaml' },
      });
      expect(result.isError).toBeFalsy();
      expect(apiRequests).toBe(before);
    } finally {
      await client.close();
      rmSync(root, { recursive: true, force: true });
    }
    const lines = stderr
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(lines).toEqual([
      expect.objectContaining({ level: 'info', tool: 'validate_grammar_file', outcome: 'ok' }),
    ]);
    expect(stderr).not.toContain('demo-grammar');
    expect(stderr).not.toContain(key);
  });

  const request = (id: number, method: string, params?: unknown) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, ...(params ? { params } : {}) });
  const tools = [
    request(2, 'tools/list'),
    request(3, 'tools/call', { name: 'get_trace', arguments: { artifactId: DOC_ID } }),
  ];
  /** The answers by id once ids 1 to 3 have each been answered. */
  async function answers(lines: string[]) {
    const env = { SPUR_API_URL: apiUrl, SPUR_API_KEY: key };
    const result = await run(env, lines, (out) => out.split('\n').length > 3);
    return new Map(
      result.stdout
        .split('\n')
        .filter((l) => l !== '')
        .map((l) => JSON.parse(l) as Record<string, unknown>)
        .map((m) => [m.id, m]),
    );
  }
  const NOT_INITIALISED = {
    code: -32600,
    message: `Session not initialised with protocol ${PINNED_PROTOCOL_VERSION}`,
  };

  it('REQ-MCP-001 AC2 a client that asks for another protocol version is refused, and so are its tool calls', async () => {
    const before = apiRequests;
    const got = await answers([
      initialize('2024-11-05'),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      ...tools,
    ]);
    expect(got.get(1)).toMatchObject({
      error: {
        code: -32602,
        message: 'Unsupported protocol version',
        data: { supported: [PINNED_PROTOCOL_VERSION], requested: '2024-11-05' },
      },
    });
    expect(got.get(1)).not.toHaveProperty('result');
    expect(got.get(2)).toMatchObject({ error: NOT_INITIALISED });
    expect(got.get(3)).toMatchObject({ error: NOT_INITIALISED });
    expect(apiRequests).toBe(before);
  });

  it('REQ-MCP-001 AC2 a client that skips initialize gets no tools over stdio and causes no API request', async () => {
    const before = apiRequests;
    const got = await answers([request(1, 'ping'), ...tools]);
    expect(got.get(1)).toMatchObject({ result: {} });
    expect(got.get(2)).toMatchObject({ error: NOT_INITIALISED });
    expect(got.get(3)).toMatchObject({ error: NOT_INITIALISED });
    expect(apiRequests).toBe(before);
  });

  it.each([
    ['no key', { SPUR_API_URL: 'https://api.example.com' }, /SPUR_API_KEY/],
    ['no url', { SPUR_API_KEY: 'spur_abc_secretvalue_0123' }, /SPUR_API_URL/],
    [
      'plain http to a remote host',
      { SPUR_API_URL: 'http://api.example.com', SPUR_API_KEY: 'spur_abc_secretvalue_0123' },
      /https/,
    ],
  ])(
    'REQ-MCP-002 AC9 %s exits 2 with a message that never shows the key',
    async (_, env, message) => {
      const result = await run(env, []);
      expect(result.code).toBe(2);
      expect(result.stdout).toBe('');
      expect(result.stderr).toMatch(message);
      expect(result.stderr).not.toContain('secretvalue');
      expect(() => JSON.parse(result.stderr.trim())).not.toThrow();
    },
  );
});
