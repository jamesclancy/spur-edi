import { execFile } from 'node:child_process';
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { LOCAL_TOOL_NAMES } from '../src/server.ts';
import { apiHarness, connect, dataOf, textOf } from './harness.ts';

// WP-817 deliverable 3, AC4 and AC5: the local tools, offered only on stdio with SPUR_MCP_ROOT.
// test_mapping_folder runs `spur mapping test --json` logic; both refuse paths outside the root.

const SAMPLES = fileURLToPath(
  new URL('../../../packages/test-fixtures/mappings/samples/', import.meta.url),
);
const GRAMMAR = fileURLToPath(
  new URL('../../../packages/grammar-packs/samples/x12/ZZ_DEMO_ORDER.sample.yaml', import.meta.url),
);
const CLI = fileURLToPath(new URL('../../cli/src/bin.ts', import.meta.url));
const exec = promisify(execFile);
const NAMES = readdirSync(SAMPLES).sort();

let base: string;
let root: string;
let outside: string;

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'b817-local-')));
  root = join(base, 'root');
  outside = join(base, 'outside');
  mkdirSync(root);
  mkdirSync(outside);
  for (const name of NAMES) cpSync(join(SAMPLES, name), join(root, name), { recursive: true });
  // A copy with one case broken, so the counts include a failure.
  cpSync(join(SAMPLES, 'edifact-orders-to-json'), join(root, 'broken'), { recursive: true });
  writeFileSync(join(root, 'broken/cases/po-7001/expected.json'), '{"wrong": true}\n');
  cpSync(GRAMMAR, join(root, 'demo.yaml'));
  writeFileSync(join(root, 'bad.yaml'), 'editype: x12\nmessageType: 1\n');
  writeFileSync(join(root, 'notes.txt'), 'not a grammar');
  // Escapes: a folder link out of the root, and links out of the root inside a folder.
  cpSync(join(SAMPLES, 'x12-demo-to-xml'), join(outside, 'sample'), { recursive: true });
  writeFileSync(join(outside, 'secret.yaml'), 'secret: true\n');
  symlinkSync(join(outside, 'sample'), join(root, 'link-out'));
  cpSync(join(SAMPLES, 'x12-demo-to-xml'), join(root, 'leaky'), { recursive: true });
  rmSync(join(root, 'leaky/cases/demo-1/input.x12'));
  symlinkSync(join(outside, 'secret.yaml'), join(root, 'leaky/cases/demo-1/input.x12'));
  symlinkSync(join(outside, 'secret.yaml'), join(root, 'grammar-link.yaml'));
  // A link that stays inside the root is fine.
  symlinkSync(join(root, 'x12-demo-to-xml'), join(root, 'link-in'));
});
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** `spur mapping test <dir> --json` as a child process; exit 1 (a case failed) still reports. */
async function cliReport(dir: string) {
  try {
    return JSON.parse(
      (await exec(process.execPath, [CLI, 'mapping', 'test', dir, '--json'])).stdout,
    );
  } catch (error) {
    return JSON.parse((error as { stdout: string }).stdout);
  }
}

async function localClient(logs: unknown[] = []) {
  const h = apiHarness();
  const client = await connect(h.fetch, h.keys.viewerByAdmin, {
    root,
    log: (line) => logs.push(line),
  });
  return { h, client };
}

describe('WP-817 local tools', () => {
  it('REQ-MCP-001 AC5 the local tools are absent from a hosted server, even with a root', async () => {
    const h = apiHarness();
    const hosted = await connect(h.fetch, h.keys.viewerByAdmin, { mode: 'hosted', root });
    const names = (await hosted.listTools()).tools.map((t) => t.name);
    for (const local of LOCAL_TOOL_NAMES) expect(names).not.toContain(local);
    const { client } = await localClient();
    const stdio = (await client.listTools()).tools.map((t) => t.name);
    for (const local of LOCAL_TOOL_NAMES) expect(stdio).toContain(local);
  });

  it.each([...NAMES, 'broken'])(
    'REQ-SCR-011 AC4 test_mapping_folder gives the pass and fail counts of spur mapping test --json on %s',
    async (name) => {
      const logs: unknown[] = [];
      const { h, client } = await localClient(logs);
      const [result, cli] = await Promise.all([
        client.callTool({ name: 'test_mapping_folder', arguments: { path: name } }),
        cliReport(join(root, name)),
      ]);
      expect(result.isError).toBeFalsy();
      const data = dataOf(result);
      expect({ passed: data.passed, failed: data.failed }).toEqual({
        passed: cli.passed,
        failed: cli.failed,
      });
      const cases = data.cases as { name: string; passed: boolean }[];
      expect(cases.map((c) => [c.name, c.passed])).toEqual(
        (cli.cases as { name: string; passed: boolean }[]).map((c) => [c.name, c.passed]),
      );
      if (name === 'broken') expect(data.failed).toBe(1);
      // SPEC-Q-1008: no case output or diff, which hold document content.
      for (const c of cases) {
        expect(c).not.toHaveProperty('output');
        expect(c).not.toHaveProperty('diff');
      }
      // No API request: the local tools work on the folder only.
      expect(h.sent).toHaveLength(0);
      expect(logs).toEqual([
        expect.objectContaining({ tool: 'test_mapping_folder', outcome: 'ok' }),
      ]);
      expect(JSON.stringify(logs)).not.toContain(name);
    },
    60_000,
  );

  it('REQ-MCP-001 AC4 test_mapping_folder runs one case and follows a link inside the root', async () => {
    const { client } = await localClient();
    const one = dataOf(
      await client.callTool({
        name: 'test_mapping_folder',
        arguments: { path: 'link-in', case: 'demo-1' },
      }),
    );
    expect((one.cases as { name: string }[]).map((c) => c.name)).toEqual(['demo-1']);
  }, 60_000);

  it.each([
    ['test_mapping_folder', '../outside/sample'],
    ['test_mapping_folder', 'x12-demo-to-xml/../../outside/sample'],
    ['test_mapping_folder', 'ABSOLUTE_OUTSIDE'],
    ['test_mapping_folder', 'link-out'],
    ['test_mapping_folder', 'leaky'],
    ['validate_grammar_file', '../outside/secret.yaml'],
    ['validate_grammar_file', 'grammar-link.yaml'],
    ['validate_grammar_file', 'ABSOLUTE_OUTSIDE'],
  ])('REQ-MCP-001 AC4 %s refuses %s, outside SPUR_MCP_ROOT', async (tool, path) => {
    const logs: unknown[] = [];
    const { client } = await localClient(logs);
    const target =
      path === 'ABSOLUTE_OUTSIDE'
        ? join(outside, tool === 'validate_grammar_file' ? 'secret.yaml' : 'sample')
        : path;
    const result = await client.callTool({ name: tool, arguments: { path: target } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toMatch(/^FORBIDDEN: .*outside SPUR_MCP_ROOT/);
    expect(textOf(result)).not.toContain('secret: true');
    expect(logs).toEqual([expect.objectContaining({ tool, outcome: 'FORBIDDEN' })]);
  });

  it('REQ-MCP-001 test_mapping_folder reports a folder it cannot read as CONFIG_INVALID', async () => {
    const { client } = await localClient();
    const result = await client.callTool({
      name: 'test_mapping_folder',
      arguments: { path: 'notes.txt' },
    });
    expect(textOf(result)).toMatch(/^CONFIG_INVALID: /);
    const missing = await client.callTool({
      name: 'test_mapping_folder',
      arguments: { path: 'nowhere' },
    });
    expect(textOf(missing)).toMatch(/^NOT_FOUND: /);
  });

  it('REQ-GRM-001 validate_grammar_file validates a grammar file in the root', async () => {
    const { h, client } = await localClient();
    const ok = dataOf(
      await client.callTool({ name: 'validate_grammar_file', arguments: { path: 'demo.yaml' } }),
    );
    expect(ok).toMatchObject({ valid: true, editype: 'x12', messageType: 'ZZ_DEMO_ORDER' });
    const bad = dataOf(
      await client.callTool({ name: 'validate_grammar_file', arguments: { path: 'bad.yaml' } }),
    );
    expect(bad.valid).toBe(false);
    expect((bad.issues as unknown[]).length).toBeGreaterThan(0);
    const notGrammar = await client.callTool({
      name: 'validate_grammar_file',
      arguments: { path: 'notes.txt' },
    });
    expect(textOf(notGrammar)).toMatch(/^CONFIG_INVALID: .*\.yaml, \.yml or \.json/);
    expect(h.sent).toHaveLength(0);
  });

  it('REQ-MCP-001 the local tools are read-only, take only a path, and say they read a local folder', async () => {
    const { client } = await localClient();
    const { tools } = await client.listTools();
    for (const name of LOCAL_TOOL_NAMES) {
      const tool = tools.find((t) => t.name === name);
      expect(tool?.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(tool?.description).toMatch(/SPUR_MCP_ROOT/);
      expect(tool?.inputSchema).toMatchObject({ additionalProperties: false });
    }
  });
});
