import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, onTestFinished } from 'vitest';
import { main } from '../src/cli.ts';
import { unsupported } from '../src/features.ts';
import { createLocalTarget, type WorkerArtifact } from '../src/local/target.ts';
import { loadScenarios, UsageError } from '../src/manifest.ts';
import { interpret, payloadKey, resultField, substituteArguments } from '../src/mcp.ts';
import { acceptContent, callTool } from '../src/mcp-client.ts';
import { buildReport, formatReport } from '../src/report.ts';
import { runScenario } from '../src/runner.ts';
import type { Target } from '../src/target.ts';
import { MARKER } from './fake-mcp-server.ts';
import { tempRoot, v2, writeScenario } from './helpers.ts';

// WP-837b (CR-093 section 5): `mcp` steps run by the runner as a scripted MCP client against a
// fake stdio MCP server (test/fake-mcp-server.ts) and a fake API on a random loopback port, which
// issues the scenario's keys, records the tool-call audit entries the server's requests carry
// (Q-959) and answers the audit query.

const FAKE = fileURLToPath(new URL('./fake-mcp-server.ts', import.meta.url));
const TENANT = '3c1f2a4b-5d6e-4f70-8a91-b2c3d4e5f601';
const FILENAME = 'partner-file-SECRET-81.edi';

interface Audit {
  id: string;
  entityId: string;
  after: { tool: string; continuation?: true };
}

/** The fake API: the runner's operations, the MCP server's requests, keys and audit entries. */
async function fakeApi(options: { failOn?: string } = {}) {
  const state = {
    keys: new Map<string, { id: string; role: string }>(),
    created: [] as string[],
    revoked: [] as string[],
    audit: [] as Audit[],
    payloadAccess: false,
    ops: [] as string[],
  };
  const handlers: Record<string, (v: Record<string, unknown>, key: string) => unknown> = {
    HoldoutUpload: () => ({
      createUpload: { uploadKey: 'k', url: `${base}/put`, headers: {} },
    }),
    HoldoutPreview: () => ({ previewConfigImport: { diffHash: 'h' } }),
    HoldoutApply: () => ({ applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } }),
    HoldoutChannels: () => ({ channels: [] }),
    HoldoutMcpKey: (v) => {
      const role = (v.scopes as string[])[0] ?? '';
      const id = randomUUID();
      const secret = `spur_${role}_${randomUUID().replaceAll('-', '')}`;
      state.keys.set(secret, { id, role });
      state.created.push(id);
      return { createApiKey: { apiKey: { id }, secret, errors: [] } };
    },
    HoldoutRevokeKey: (v) => {
      state.revoked.push(String(v.id));
      return { revokeApiKey: { deletedId: v.id, errors: [] } };
    },
    HoldoutMcpPayloadAccess: (v) => {
      state.payloadAccess = v.enabled === true;
      return {
        setTenantMcpPayloadAccess: {
          tenant: { mcpPayloadAccess: state.payloadAccess },
          errors: [],
        },
      };
    },
    HoldoutMcpAudit: () => ({
      auditEvents: {
        pageInfo: { hasNextPage: false, endCursor: null },
        edges: state.audit.map((node) => ({ node })),
      },
    }),
    FakeMe: (_v, key) => ({
      me: {
        role: (state.keys.get(key)?.role ?? '').toUpperCase(),
        mcpPayloadAccess: state.payloadAccess,
      },
    }),
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      if (req.url === '/put') {
        res.writeHead(200).end();
        return;
      }
      const { query, variables } = JSON.parse(Buffer.concat(chunks).toString('utf8')) as {
        query: string;
        variables?: Record<string, unknown>;
      };
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
      state.ops.push(op);
      const key = String(req.headers.authorization ?? '').replace(/^Bearer /, '');
      const call = req.headers['spur-mcp-call'];
      const tool = req.headers['spur-mcp-tool'];
      if (typeof call === 'string' && typeof tool === 'string') {
        // Q-977: one entry per call id; later requests of the call are continuation rows.
        const seen = state.audit.some((a) => a.entityId === call);
        state.audit.push({
          id: randomUUID(),
          entityId: call,
          after: { tool, ...(seen ? { continuation: true as const } : {}) },
        });
      }
      res.setHeader('content-type', 'application/json');
      if (op === options.failOn) {
        res.end(JSON.stringify({ errors: [{ extensions: { code: 'X' } }] }));
        return;
      }
      res.end(JSON.stringify({ data: handlers[op]?.(variables ?? {}, key) ?? {} }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  onTestFinished(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return { base, state };
}

async function stack(options: { failOn?: string; mcpServer?: string[] } = {}) {
  const api = await fakeApi(options);
  const target = createLocalTarget({
    apiUrl: `${api.base}/graphql`,
    createTenant: async () => ({ tenantId: TENANT, key: 'spur_admin_key', slug: 'holdout-3c1f' }),
    startWorker: async () => ({
      stop: async () => {},
      artifacts: async () => [
        {
          id: 'f-1',
          kind: 'file',
          direction: 'in',
          stage: 'received',
          status: 'ok',
          ackState: 'none',
          filename: FILENAME,
        } as WorkerArtifact,
      ],
    }),
    twins: {},
    mcpServer: { command: process.execPath, args: options.mcpServer ?? [FAKE] },
  });
  return { target, ...api };
}

async function run(target: Target, over: Record<string, unknown>) {
  const root = await tempRoot();
  await writeScenario(
    root,
    'mcp',
    v2({ set: 'E', description: 'Synthetic: one MCP tool call.', expect: {}, ...over }),
  );
  const [scenario] = await loadScenarios(root);
  const result = await runScenario(target, scenario as never, { pollMs: 10 });
  await target.close();
  const text = `${JSON.stringify(result)}\n${formatReport(buildReport([result], 'local'))}`;
  return { result, text };
}

const mcp = (over: Record<string, unknown>) => ({ do: 'mcp', ...over });

describe('WP-837b mcp steps on a fake MCP server', () => {
  it('WP-837b AC1 REQ-MCP-008 search_documents as a viewer passes, with one mcp.tool_call audit entry for its call', async () => {
    const { target, state } = await stack();
    const { result } = await run(target, {
      steps: [
        mcp({
          tool: 'search_documents',
          as: 'viewer',
          arguments: { status: 'ERROR' },
          expect: { fields: { 'items[1]:status': 'ERROR', count: '1', 'items[1]:test': 'false' } },
        }),
      ],
    });
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    expect(state.audit).toHaveLength(1);
    expect(state.audit[0]?.after.tool).toBe('search_documents');
    // The key was made for the scenario with the step's role.
    expect([...state.keys.values()].map((k) => k.role)).toEqual(['viewer']);
  });

  it('WP-837b AC1 a call that leaves no audit entry, or entries for two calls, fails naming counts only', async () => {
    for (const [tool, count] of [
      ['no_audit', 0],
      ['double_audit', 2],
    ] as const) {
      const { target } = await stack();
      const { result } = await run(target, {
        steps: [mcp({ tool, as: 'viewer', expect: {} })],
      });
      expect(result.symptoms).toEqual([
        `step 1 (mcp): tool ${tool} left ${count} mcp.tool_call audit entries, expected 1`,
      ]);
    }
  }, 20_000);

  it('WP-837b Q-1107 a call that ends in an error and leaves one audit entry passes', async () => {
    const { target, state } = await stack();
    const { result } = await run(target, {
      steps: [mcp({ tool: 'leak_error', expect: { error: 'BAD_USER_INPUT' } })],
    });
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    expect(state.audit.map((a) => a.after.tool)).toEqual(['leak_error']);
  });

  it('WP-837b Q-1107 a call that ends in an error and leaves entries for two calls fails', async () => {
    const { target } = await stack();
    const { result } = await run(target, {
      steps: [mcp({ tool: 'double_error', expect: { error: 'NOT_FOUND' } })],
    });
    expect(result.symptoms).toEqual([
      'step 1 (mcp): tool double_error left 2 mcp.tool_call audit entries, expected at most 1',
    ]);
  });

  it('WP-837b Q-1107 a call whose audit entry names another tool fails', async () => {
    const { target } = await stack();
    const { result } = await run(target, {
      steps: [mcp({ tool: 'other_tool_error', expect: { error: 'NOT_FOUND' } })],
    });
    expect(result.symptoms).toEqual([
      'step 1 (mcp): tool other_tool_error left an mcp.tool_call audit entry for another tool',
    ]);
  });

  it('WP-837b the key reaches the MCP server through its environment only, never its arguments', async () => {
    const out = join(await tempRoot(), 'launch.json');
    const spy =
      'require("node:fs").writeFileSync(process.argv[1], JSON.stringify({ argv: process.argv, ' +
      'env: process.env })); process.exit(2)';
    const { target, state } = await stack({ mcpServer: ['-e', spy, out] });
    await run(target, { steps: [mcp({ tool: 'search_documents', expect: {} })] });
    const seen = JSON.parse(await readFile(out, 'utf8')) as {
      argv: string[];
      env: Record<string, string>;
    };
    const [key] = [...state.keys.keys()];
    expect(key).toMatch(/^spur_operator_/);
    expect(seen.env.SPUR_API_KEY).toBe(key);
    // The runner's own environment does not reach the server (Node may add its own entries).
    expect(seen.env.SPUR_API_URL).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/graphql$/);
    expect(seen.env.PATH).toBeUndefined();
    expect(seen.env.HOME).toBeUndefined();
    expect(JSON.stringify(seen.argv)).not.toContain(key as string);
  });

  it('WP-837b AC2 REQ-MCP-007 retry_documents: refused for a viewer and for an operator without elicitation, a run id with accept', async () => {
    const { target, state } = await stack();
    const { result } = await run(target, {
      steps: [
        mcp({
          tool: 'retry_documents',
          as: 'viewer',
          arguments: { ids: ['a-1'] },
          expect: { error: 'FORBIDDEN' },
        }),
        mcp({
          tool: 'retry_documents',
          arguments: { ids: ['a-1'] },
          elicitation: 'unsupported',
          expect: { error: 'FORBIDDEN' },
        }),
        mcp({
          tool: 'retry_documents',
          arguments: { ids: ['a-1'] },
          elicitation: 'decline',
          expect: { error: 'NOT_CONFIRMED' },
        }),
        mcp({
          tool: 'retry_documents',
          as: 'operator',
          arguments: { ids: ['a-1'] },
          elicitation: 'accept',
          expect: { fields: { runId: 'run-1', 'run:status': 'RUNNING' } },
        }),
      ],
    });
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    // Refusals made before any API request leave no entry (SPEC-Q-1107); the accepted call one.
    expect(state.audit.map((a) => a.after.tool)).toEqual(['retry_documents']);
    // One key per role, the default role operator.
    expect([...state.keys.values()].map((k) => k.role)).toEqual(['viewer', 'operator']);
  });

  it('WP-837b AC2 an expectation that does not hold names the tool and the codes', async () => {
    const { target } = await stack();
    const { result } = await run(target, {
      steps: [
        mcp({
          tool: 'retry_documents',
          arguments: { ids: ['a-1'] },
          expect: { error: 'NOT_CONFIRMED' },
        }),
      ],
    });
    expect(result.symptoms).toEqual([
      'step 1 (mcp): tool retry_documents returned error FORBIDDEN, expected NOT_CONFIRMED',
    ]);
    const second = await stack();
    const done = await run(second.target, {
      steps: [mcp({ tool: 'search_documents', expect: { error: 'FORBIDDEN' } })],
    });
    expect(done.result.symptoms).toEqual([
      'step 1 (mcp): tool search_documents returned no error, expected FORBIDDEN',
    ]);
  });

  it('WP-837b AC3 REQ-MCP-010 a payload tool passes noPayload with the setting off; with tenantSettings on, an operator gets the tree', async () => {
    const off = await stack();
    const first = await run(off.target, {
      steps: [
        mcp({ tool: 'get_document_tree', arguments: { id: 'a-1' }, expect: { noPayload: true } }),
      ],
    });
    expect(first.result).toMatchObject({ passed: true, symptoms: [] });
    expect(off.state.ops).not.toContain('HoldoutMcpPayloadAccess');

    const on = await stack();
    const second = await run(on.target, {
      tenantSettings: { mcpPayloadAccess: true },
      steps: [
        mcp({
          tool: 'get_document_tree',
          as: 'operator',
          arguments: { id: 'a-1' },
          expect: { fields: { format: 'json', artifactId: 'a-1' } },
        }),
      ],
    });
    expect(second.result).toMatchObject({ passed: true, symptoms: [] });
    // Set before the first step: before the key was made.
    expect(on.state.ops.indexOf('HoldoutMcpPayloadAccess')).toBeLessThan(
      on.state.ops.indexOf('HoldoutMcpKey'),
    );
    // noPayload on a result that holds the tree fails, naming the field only.
    const leak = await stack();
    const third = await run(leak.target, {
      tenantSettings: { mcpPayloadAccess: true },
      steps: [
        mcp({ tool: 'get_document_tree', arguments: { id: 'a-1' }, expect: { noPayload: true } }),
      ],
    });
    expect(third.result.symptoms).toEqual([
      'step 1 (mcp): tool get_document_tree result holds payload field content',
    ]);
    expect(third.text).not.toContain(MARKER);
  });

  it('WP-837b AC3 a failing setTenantMcpPayloadAccess fails the setup with its code', async () => {
    const { target, state } = await stack({ failOn: 'HoldoutMcpPayloadAccess' });
    const { result } = await run(target, {
      tenantSettings: { mcpPayloadAccess: true },
      steps: [mcp({ tool: 'search_documents', expect: {} })],
    });
    expect(result.symptoms).toEqual([
      'setup failed: tenantSettings: HoldoutMcpPayloadAccess failed (X)',
    ]);
    expect(state.created).toEqual([]);
  });

  it('WP-837b AC5 a failing mcp step names the step, tool and codes only, never result content', async () => {
    const cases: [Record<string, unknown>, string][] = [
      [
        mcp({ tool: 'search_documents', expect: { fields: { 'items[1]:filename': 'other' } } }),
        'step 1 (mcp): tool search_documents result field items[1]:filename does not match',
      ],
      [
        mcp({ tool: 'search_documents', expect: { fields: { 'items[2]:id': 'x' } } }),
        'step 1 (mcp): tool search_documents result has no value at items[2]:id',
      ],
      [
        mcp({ tool: 'leak_error', expect: { fields: { message: MARKER } } }),
        'step 1 (mcp): tool leak_error returned error BAD_USER_INPUT',
      ],
      [
        mcp({ tool: 'leak_error', expect: { error: 'NOT_FOUND' } }),
        'step 1 (mcp): tool leak_error returned error BAD_USER_INPUT, expected NOT_FOUND',
      ],
      [
        mcp({ tool: 'rpc_fail', expect: {} }),
        'step 1 (mcp): tool rpc_fail returned error INVALID_PARAMS',
      ],
      [
        mcp({ tool: 'crash', expect: {} }),
        'step 1 (mcp): tool crash: the MCP server exited before it answered (exit 3)',
      ],
      [
        mcp({ tool: 'retry_documents', arguments: { ids: [MARKER] }, expect: { error: 'X' } }),
        'step 1 (mcp): tool retry_documents returned error FORBIDDEN, expected X',
      ],
    ];
    for (const [step, symptom] of cases) {
      const { target } = await stack();
      const { result, text } = await run(target, { steps: [step] });
      expect(result.symptoms).toEqual([symptom]);
      expect(text).not.toContain(MARKER);
    }
  }, 30_000);

  it('WP-837b captures are substituted into arguments and expected fields', async () => {
    const { target } = await stack();
    const { result } = await run(target, {
      steps: [
        { do: 'capture', name: 'fn', from: { artifact: { kind: 'file' }, field: 'filename' } },
        mcp({
          tool: 'search_documents',
          arguments: { filename: '{{capture:fn}}' },
          expect: { fields: { 'items[1]:filename': 'name {{capture:fn}}' } },
        }),
      ],
    });
    // The fake server echoes the filename argument; the expected value has a prefix it lacks.
    expect(result.symptoms).toEqual(
      ['step 1 (mcp): tool search_documents result field items[1]:filename does not match'].map(
        (s) => s.replace('step 1', 'step 2'),
      ),
    );
    const again = await stack();
    const passed = await run(again.target, {
      steps: [
        { do: 'capture', name: 'fn', from: { artifact: { kind: 'file' }, field: 'filename' } },
        mcp({
          tool: 'search_documents',
          arguments: { filename: 'x-{{capture:fn}}' },
          expect: { fields: { 'items[1]:filename': 'x-{{capture:fn}}' } },
        }),
      ],
    });
    expect(passed.result).toMatchObject({ passed: true, symptoms: [] });
    expect(passed.text).not.toContain(FILENAME);
    const captures = new Map([['po', 'PO-1']]);
    expect(
      substituteArguments(
        { a: ['x {{capture:po}}', 2, null], b: { c: '{{capture:po}}' } },
        captures,
      ),
    ).toEqual({ value: { a: ['x PO-1', 2, null], b: { c: 'PO-1' } } });
    expect(substituteArguments({ a: ['{{capture:nope}}'] }, captures)).toEqual({ missing: 'nope' });
  });

  it('WP-837b AC6 keys made for a scenario are revoked at its end, after a pass, a failure and a server crash', async () => {
    for (const tool of ['search_documents', 'leak_error', 'crash']) {
      const { target, state } = await stack();
      await run(target, {
        steps: [
          mcp({ tool, as: 'viewer', expect: {} }),
          mcp({ tool: 'search_documents', as: 'admin', expect: {} }),
        ],
      });
      expect(state.created.length).toBeGreaterThan(0);
      expect(state.revoked.sort()).toEqual([...state.created].sort());
    }
  }, 20_000);

  it('WP-837b AC6 a revoke that fails is listed as clean-up; a key that cannot be made fails the step', async () => {
    const first = await stack({ failOn: 'HoldoutRevokeKey' });
    const done = await run(first.target, {
      steps: [mcp({ tool: 'search_documents', expect: {} })],
    });
    expect(done.result).toMatchObject({ passed: true, cleanup: ['mcp keys not revoked: 1'] });
    const second = await stack({ failOn: 'HoldoutMcpKey' });
    const failed = await run(second.target, {
      steps: [mcp({ tool: 'search_documents', expect: {} })],
    });
    expect(failed.result.symptoms).toEqual([
      'step 1 (mcp): tool search_documents: HoldoutMcpKey failed (X)',
    ]);
  });

  it('WP-837b a server that does not start fails the step without its output', async () => {
    const { target } = await stack({ mcpServer: ['-e', 'process.exit(2)'] });
    const { result } = await run(target, {
      steps: [mcp({ tool: 'search_documents', expect: {} })],
    });
    expect(result.symptoms).toEqual([
      'step 1 (mcp): tool search_documents: the MCP server exited before it answered (exit 2)',
    ]);
  });
});

describe('WP-837b manifest and load rules', () => {
  it('WP-837b the mcp step and tenantSettings are supported by this runner', async () => {
    const root = await tempRoot();
    await writeScenario(
      root,
      'mcp',
      v2({
        set: 'E',
        tenantSettings: { mcpPayloadAccess: true },
        steps: [mcp({ tool: 'search_documents', expect: { noPayload: true } })],
      }),
    );
    const [scenario] = await loadScenarios(root);
    expect(unsupported(scenario?.manifest as never)).toEqual([]);
  });

  it('WP-837b refuses a capture used before it is defined and a field path that is not one', async () => {
    const cases: [Record<string, unknown>, RegExp][] = [
      [
        mcp({ tool: 't', arguments: { ids: ['{{capture:po}}'] }, expect: {} }),
        /steps\.0\.arguments\.ids\.0: capture used before it is defined/,
      ],
      [
        mcp({ tool: 't', expect: { fields: { runId: '{{capture:run}}' } } }),
        /steps\.0\.expect\.fields\.runId: capture used before it is defined/,
      ],
      [mcp({ tool: 't', expect: { fields: { 'a[0]': 'x' } } }), /not a result field path/],
    ];
    for (const [step, message] of cases) {
      const root = await tempRoot();
      await writeScenario(root, 'bad', v2({ set: 'E', steps: [step] }));
      const error = await loadScenarios(root).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(UsageError);
      expect((error as Error).message).toMatch(message);
    }
  });

  it('WP-837b AC4 transport http on a target without the hosted server fails at load with exit 2', async () => {
    const root = await tempRoot();
    await writeScenario(
      root,
      'hosted',
      v2({ set: 'E', steps: [mcp({ tool: 'search_documents', transport: 'http', expect: {} })] }),
    );
    for (const command of ['run', 'check']) {
      const { target, state } = await stack();
      const err: string[] = [];
      const code = await main([command, '--scenarios', root], {
        env: {},
        out: () => {},
        err: (t) => err.push(t),
        target: async () => target,
      });
      expect(code).toBe(2);
      expect(err.join('')).toMatch(
        /hosted: step 1 \(mcp\): transport http needs the hosted MCP server, which target local does not turn on/,
      );
      // Nothing was opened.
      expect(state.ops).toEqual([]);
    }
    // runScenario refuses it the same way when called directly.
    const { target } = await stack();
    const [scenario] = await loadScenarios(root);
    await expect(runScenario(target, scenario as never)).rejects.toThrow(UsageError);
    await target.close();
  });
});

describe('WP-837b the scripted client and result reading', () => {
  it('WP-837b reads codes from tool errors and protocol errors, and the data block of a result', () => {
    const block = (v: unknown) => `Preamble.\n\n\`\`\`json spur-data\n${JSON.stringify(v)}\n\`\`\``;
    expect(interpret({ kind: 'unlisted' })).toEqual({ error: 'FORBIDDEN' });
    expect(interpret({ kind: 'rpc-error', code: -32601 })).toEqual({ error: 'METHOD_NOT_FOUND' });
    expect(interpret({ kind: 'rpc-error', code: -1 })).toEqual({ error: 'PROTOCOL_ERROR' });
    expect(interpret({ kind: 'result', isError: true, text: 'NOT_FOUND: No such id' })).toEqual({
      error: 'NOT_FOUND',
    });
    expect(
      interpret({ kind: 'result', isError: true, text: `NOT_STARTED\n\n${block({ a: 1 })}` }),
    ).toEqual({ error: 'NOT_STARTED', data: { a: 1 } });
    expect(
      interpret({ kind: 'result', isError: true, text: 'MCP error -32602: Tool x disabled' }),
    ).toEqual({ error: 'INVALID_PARAMS' });
    expect(interpret({ kind: 'result', isError: true, text: `free text ${MARKER}` })).toEqual({
      error: '(other)',
    });
    expect(interpret({ kind: 'result', isError: false, text: block({ runId: 'r' }) })).toEqual({
      data: { runId: 'r' },
    });
    expect(
      interpret({ kind: 'result', isError: false, text: '```json spur-data\n{\n```' }),
    ).toEqual({});
  });

  it('WP-837b resolves result field paths to one scalar, and finds payload keys at any depth', () => {
    const data = { runs: [{ id: 'a' }, { id: 'b' }], run: { n: 2, ok: null }, list: [1] };
    expect(resultField(data, 'runs[last]:id')).toBe('b');
    expect(resultField(data, 'runs[1]/id')).toBe('a');
    expect(resultField(data, 'runs/id')).toBeUndefined();
    expect(resultField(data, 'run:n')).toBe('2');
    expect(resultField(data, 'run[1]:ok')).toBe('null');
    expect(resultField(data, 'run[2]:n')).toBeUndefined();
    expect(resultField(data, 'runs')).toBeUndefined();
    expect(resultField(data, 'run:missing')).toBeUndefined();
    expect(resultField(data, 'nope')).toBeUndefined();
    expect(resultField('x', 'run')).toBeUndefined();
    expect(payloadKey({ a: [{ b: { tree: {} } }] })).toBe('tree');
    expect(payloadKey({ a: ['content'], downloadUrl: 'u' })).toBe('downloadUrl');
    expect(payloadKey({ a: 1 })).toBeUndefined();
    expect(payloadKey(undefined)).toBeUndefined();
  });

  it('WP-837b an accepted elicitation ticks each box and keeps defaults', () => {
    expect(
      acceptContent({
        requestedSchema: {
          properties: {
            confirm: { type: 'boolean', default: false },
            note: { type: 'string', default: 'n' },
            other: { type: 'string' },
            bad: 1,
          },
        },
      }),
    ).toEqual({ confirm: true, note: 'n' });
    expect(acceptContent(undefined)).toEqual({});
  });

  it('WP-837b a server line longer than the cap fails the call without its content', async () => {
    const api = await stack();
    const key = 'spur_operator_0123456789abcdef0123';
    api.state.keys.set(key, { id: 'k', role: 'operator' });
    const launch = {
      command: process.execPath,
      args: [FAKE],
      env: { SPUR_API_URL: `${api.base}/graphql`, SPUR_API_KEY: key },
    };
    const error = await callTool(
      launch,
      'long_line',
      {},
      {
        elicitation: 'unsupported',
        maxLineBytes: 64 * 1024,
      },
    ).catch((e: unknown) => e);
    expect((error as Error).message).toBe('the MCP server wrote a message over 65536 bytes');
    expect((error as Error).message).not.toContain(MARKER);
    // Within the cap, the same server's lines are read as usual.
    const ok = await callTool(launch, 'search_documents', {}, { elicitation: 'unsupported' });
    expect(ok).toMatchObject({ kind: 'result', isError: false });
    await api.target.close();
  });

  it('WP-837b a server that does not answer in time is stopped and named TIMEOUT', async () => {
    const launch = {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      env: {},
    };
    await expect(
      callTool(launch, 't', {}, { elicitation: 'unsupported', timeoutMs: 200 }),
    ).rejects.toThrow('the MCP server did not answer within 0.2 s (TIMEOUT)');
    const closed = new AbortController();
    closed.abort();
    await expect(
      callTool(launch, 't', {}, { elicitation: 'unsupported', signal: closed.signal }),
    ).rejects.toThrow('SESSION_CLOSED');
    await expect(
      callTool(
        { command: '/nonexistent/spur-mcp', args: [], env: {} },
        't',
        {},
        {
          elicitation: 'unsupported',
        },
      ),
    ).rejects.toThrow('the MCP server did not start');
  });
});
