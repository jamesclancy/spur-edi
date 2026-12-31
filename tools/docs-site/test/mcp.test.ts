// WP-914: the MCP server page of the user guide. Its tool and resource tables must equal what the
// real server offers (mcp-probe.ts), with each tool's lowest role and whether it asks the human
// first; the payload rules, the limits and the hosted settings it states are read from the code
// that enforces them (apps/mcp, packages/graphql, packages/domain, the console and infra/cdk).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tenantSettingsSchema } from '@spur/domain';
import { API_TIMEOUT_MS } from '@spur/mcp/src/client.ts';
import { parseMcpEnv } from '@spur/mcp/src/config.ts';
import { DATA_PREAMBLE } from '@spur/mcp/src/data-block.ts';
import {
  CALLS_PER_MINUTE,
  MAX_SESSIONS_PER_SUBJECT,
  SESSION_IDLE_MS,
  TENANT_PARAM,
} from '@spur/mcp/src/hosted.ts';
import { MAX_PAYLOAD_BYTES } from '@spur/mcp/src/payload-tools.ts';
import { PINNED_PROTOCOL_VERSION } from '@spur/mcp/src/server.ts';
import { PAGE_DEFAULT, PAGE_MAX } from '@spur/mcp/src/tool-kit.ts';
import { CONFIRM_TIMEOUT_MS, MAX_IDS } from '@spur/mcp/src/write-tools.ts';
import { beforeAll, describe, expect, it } from 'vitest';
import { ENVIRONMENTS } from '../../../infra/cdk/src/config/index.ts';
import { environmentConfigSchema } from '../../../infra/cdk/src/config/schema.ts';
import { buildSite } from '../src/site.ts';
import {
  type Role,
  readCapabilities,
  readMcpPayloadMinRole,
  readRoleGates,
  readRoleOrder,
  repoFile,
  tableUnder,
} from './access-sources.ts';
import { codeBlocks, plainText, section } from './guide-sources.ts';
import { type CallOutcome, callEveryTool, listedResources, listedTools } from './mcp-probe.ts';

const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const mcp = readFileSync(join(guideDir, 'integrate/mcp.md'), 'utf8');

const MCP_PAYLOAD_GUARD = 'packages/graphql/src/mcp-payload.ts';
const ADMIN_SCHEMA = 'packages/graphql/src/schema/admin.ts';
const PAYLOAD_SETTING_UI = 'apps/web/src/components/admin/tenant-mcp-payload-setting.tsx';
const MCP_STACK = 'infra/cdk/src/stacks/mcp-stack.ts';
const MCP_RUNBOOK = 'docs/runbooks/mcp-server.md';
const MCP_CONFIG = 'apps/mcp/src/config.ts';

/** `ADMIN` as the guide prints it: `Admin`. */
const roleName = (role: Role) => `${role[0]}${role.slice(1).toLowerCase()}`;
const unquote = (cell: string) => cell.replace(/`/g, '');

/** The tool tables of "What the assistant can do", by heading. */
const TOOL_TABLES = ['Read tools', 'Write tools', 'Payload tools', 'Local tools'] as const;
const TOOL_HEADER = ['Tool', 'What it does', 'Lowest role', 'Asks you first'];

interface Manifest {
  /** Every tool of a stdio server with a root folder, for an Admin with payload access on. */
  all: string[];
  /** The lowest role each tool is listed for. */
  minRole: Map<string, Role>;
  /** Listed only when the tenant turned on payload access. */
  payloadOnly: string[];
  /** Offered by the stdio server only. */
  localOnly: string[];
  calls: Map<string, CallOutcome>;
  /** Resources and resource templates, with the lowest role they are listed for. */
  resources: Map<string, Role>;
}

async function readManifest(): Promise<Manifest> {
  const order = readRoleOrder();
  const minRole = new Map<string, Role>();
  const resources = new Map<string, Role>();
  let previous: string[] = [];
  for (const role of order) {
    const tools = await listedTools({ role, payloadAccess: true, mode: 'stdio' });
    // A higher role is never offered less.
    expect(tools, role).toEqual(expect.arrayContaining(previous));
    previous = tools;
    for (const tool of tools) if (!minRole.has(tool)) minRole.set(tool, role);
    for (const uri of await listedResources({ role, payloadAccess: true, mode: 'stdio' })) {
      if (!resources.has(uri)) resources.set(uri, role);
    }
  }
  const all = await listedTools({ role: 'ADMIN', payloadAccess: true, mode: 'stdio' });
  const off = await listedTools({ role: 'ADMIN', payloadAccess: false, mode: 'stdio' });
  const hosted = await listedTools({ role: 'ADMIN', payloadAccess: true, mode: 'hosted' });
  return {
    all,
    minRole,
    payloadOnly: all.filter((t) => !off.includes(t)),
    localOnly: all.filter((t) => !hosted.includes(t)),
    calls: await callEveryTool(),
    resources,
  };
}

const sorted = (names: Iterable<string>) => [...names].sort();

describe('WP-914 AC1 the tool and resource tables equal the server', () => {
  let manifest: Manifest;
  beforeAll(async () => {
    manifest = await readManifest();
  }, 60_000);

  const tables = () =>
    Object.fromEntries(
      TOOL_TABLES.map((heading) => {
        const table = tableUnder(mcp, heading);
        expect(table.header, heading).toEqual(TOOL_HEADER);
        return [heading, table.rows.map((row) => row.map(unquote))];
      }),
    ) as Record<(typeof TOOL_TABLES)[number], string[][]>;

  it('WP-914 AC1 REQ-MCP-004 the page lists every tool the server offers, once', () => {
    const names = Object.values(tables()).flatMap((rows) => rows.map((r) => r[0] as string));
    expect(new Set(names).size).toBe(names.length);
    expect(sorted(names)).toEqual(sorted(manifest.all));
    expect(manifest.all.length).toBeGreaterThanOrEqual(20);
  });

  it('WP-914 AC1 REQ-MCP-004 REQ-MCP-007 each tool row names its lowest role and whether it asks first', () => {
    for (const rows of Object.values(tables())) {
      for (const [tool, , role, asks] of rows) {
        const outcome = manifest.calls.get(tool as string);
        expect(outcome?.ran, `${tool} was not reached`).toBe(true);
        expect(role, tool).toBe(roleName(manifest.minRole.get(tool as string) as Role));
        expect(asks, tool).toBe(outcome?.confirmed ? 'Yes' : 'No');
      }
    }
  });

  it('WP-914 AC1 REQ-MCP-007 REQ-MCP-010 the sections group the tools as the server does', () => {
    const t = tables();
    const names = (rows: string[][]) => sorted(rows.map((r) => r[0] as string));
    const confirmed = [...manifest.calls].filter(([, o]) => o.confirmed).map(([tool]) => tool);
    expect(names(t['Write tools'])).toEqual(sorted(confirmed));
    expect(names(t['Payload tools'])).toEqual(sorted(manifest.payloadOnly));
    expect(names(t['Local tools'])).toEqual(sorted(manifest.localOnly));
    expect(confirmed.length).toBeGreaterThan(0);
    expect(manifest.payloadOnly.length).toBeGreaterThan(0);
    expect(manifest.localOnly.length).toBeGreaterThan(0);
  });

  it('WP-914 AC1 REQ-MCP-004 the resource table equals the server resources and their lowest role', () => {
    const table = tableUnder(mcp, 'Resources');
    expect(table.header).toEqual(['Resource', 'What it holds', 'Lowest role']);
    const rows = table.rows.map((row) => row.map(unquote));
    expect(sorted(rows.map((r) => r[0] as string))).toEqual(sorted(manifest.resources.keys()));
    for (const [uri, , role] of rows) {
      expect(role, uri).toBe(roleName(manifest.resources.get(uri as string) as Role));
    }
  });
});

describe('WP-914 AC2 payload access', () => {
  const payloadText = () => plainText(section(mcp, 'Payload access'));

  it('WP-914 AC2 REQ-MCP-010 off by default: an absent setting is off, and the page says so', () => {
    expect(tenantSettingsSchema.parse({}).mcpPayloadAccess).toBeUndefined();
    expect(repoFile('apps/api/src/sources/tenant-settings.ts')).toContain(
      '.mcpPayloadAccess === true',
    );
    expect(repoFile(PAYLOAD_SETTING_UI)).toContain('Off by default.');
    expect(payloadText()).toMatch(/off by default/i);
  });

  it('WP-914 AC2 REQ-WEB-016 only an Admin turns it on, after the warning the console shows', () => {
    const caps = readCapabilities();
    const gates = readRoleGates(PAYLOAD_SETTING_UI).map((cap) => caps.get(cap));
    expect(gates).toEqual(['ADMIN']);
    expect(repoFile(ADMIN_SCHEMA)).toMatch(
      /setTenantMcpPayloadAccess: t\.field\(\{[^}]*authScopes: \{ admin: true \}/,
    );
    const ui = repoFile(PAYLOAD_SETTING_UI);
    const label = /<label htmlFor=\{`\$\{id\}-mcp`\}>([^<]+)<\/label>/.exec(ui)?.[1];
    const title = /<DialogTitle[^>]*>\s*([^<]+?)\s*<\/DialogTitle>/.exec(ui)?.[1];
    expect(label).toBeDefined();
    expect(title).toBeDefined();
    expect(payloadText()).toContain(label as string);
    expect(payloadText()).toContain(title as string);
    expect(payloadText()).toContain('Only an Admin');
    expect(payloadText()).toContain('Admin > Users');
    for (const phrase of ['model provider', 'personal and commercial data']) {
      expect(ui).toContain(phrase);
      expect(payloadText(), phrase).toContain(phrase);
    }
  });

  it('WP-914 AC2 REQ-MCP-010 the roles that may read are the ones the server and the API allow', () => {
    const min = readMcpPayloadMinRole();
    expect(repoFile(MCP_PAYLOAD_GUARD)).toContain(
      `hasRole(ctx.principal.role, '${min.toLowerCase()}')`,
    );
    expect(payloadText()).toContain(`${roleName(min)} and above`);
    const below = readRoleOrder().slice(0, readRoleOrder().indexOf(min));
    for (const role of below) expect(payloadText()).toContain(`${roleName(role)}s never`);
  });

  it('WP-914 AC2 REQ-MCP-010 the size limit is the server limit', () => {
    expect(payloadText()).toContain(`${MAX_PAYLOAD_BYTES / 1024} KiB`);
    expect(payloadText()).toContain('truncated');
  });

  it('WP-914 AC2 REQ-MCP-010 REQ-SEC-008 every read is audited under the API action names', () => {
    const action = /export const MCP_PAYLOAD_READ_ACTION = '([^']+)';/.exec(
      repoFile(MCP_PAYLOAD_GUARD),
    )?.[1];
    expect(action).toBe('mcp.payload_read');
    expect(payloadText()).toContain(action as string);
    expect(repoFile('packages/graphql/src/schema/runs.ts')).toContain(
      "action: 'artifact.download'",
    );
    expect(payloadText()).toContain('artifact.download');
    expect(payloadText()).toContain('next request');
  });
});

describe('WP-914 AC3 the hosted server settings', () => {
  const defaults = environmentConfigSchema.parse(ENVIRONMENTS.test);

  /** The value at a dotted path of the parsed config. */
  const at = (path: string): unknown =>
    path.split('.').reduce<unknown>((v, key) => (v as Record<string, unknown>)?.[key], defaults);
  const shown = (value: unknown) =>
    value === undefined || (Array.isArray(value) && value.length === 0)
      ? 'none'
      : typeof value === 'object'
        ? Object.entries(value as object)
            .map(([k, v]) => `${k} ${v}`)
            .join(', ')
        : String(value);

  it('WP-914 AC3 Q-956 each setting is a real infra/cdk setting with the default the page states', () => {
    const table = tableUnder(mcp, 'Settings');
    expect(table.header).toEqual(['Setting', 'Default', 'What it does']);
    const rows = table.rows.map((row) => row.map(unquote));
    expect(rows[0]?.[0]).toBe('mcp.enabled');
    expect(defaults.mcp.enabled).toBe(false);
    for (const [setting, value] of rows) {
      const schemaPath = (setting as string).split('.');
      const parent = schemaPath.slice(0, -1).join('.');
      expect(parent === '' || at(parent) !== undefined, `${setting}: no ${parent}`).toBe(true);
      expect(value, setting).toBe(shown(at(setting as string)));
    }
    // Every committed environment leaves it off.
    for (const [env, input] of Object.entries(ENVIRONMENTS)) {
      expect(environmentConfigSchema.parse(input).mcp.enabled, env).toBe(false);
    }
  });

  it('WP-914 AC3 turning it on needs the settings the page names as required', () => {
    const result = environmentConfigSchema.safeParse({
      ...ENVIRONMENTS.test,
      mcp: { enabled: true },
    });
    expect(result.success).toBe(false);
    const required = (result.error?.issues ?? [])
      .filter((i) => i.message.includes('is required when mcp.enabled is true'))
      .map((i) => i.path.join('.'));
    expect(sorted(required)).toEqual(['auth.mcpClient', 'mcp.domainName']);
    const steps = plainText(section(mcp, 'Turn on the hosted server'));
    for (const path of required) expect(steps, path).toContain(path);
    expect(steps).toContain('callbackUrls');
  });

  it('WP-914 AC3 REQ-SEC-011 what the deployment creates, and the runbook alarms', () => {
    const text = plainText(section(mcp, 'What the deployment creates'));
    const resourcePath = /export const MCP_RESOURCE_PATH = '([^']+)';/.exec(
      repoFile(MCP_STACK),
    )?.[1];
    expect(text).toContain(`https://<mcp.domainName>${resourcePath}`);
    const alarms = [...repoFile(MCP_RUNBOOK).matchAll(/^### ([\w-]+)$/gm)].map((m) => m[1]);
    expect(alarms.length).toBe(3);
    for (const alarm of alarms) expect(text, alarm).toContain(`spur-<env>-${alarm}`);
    for (const phrase of ['no access to', 'web ACL', MCP_RUNBOOK]) {
      expect(text, phrase).toContain(phrase);
    }
  });
});

describe('WP-914 AC4 the client configuration examples hold placeholders only', () => {
  it('WP-914 AC4 REQ-MCP-002 the local example names only the settings the server reads, with a fake key', () => {
    const local = codeBlocks(section(mcp, 'Connect locally')).find((b) => b.lang === 'json');
    const config = JSON.parse(local?.text ?? 'null') as {
      mcpServers: Record<string, { command: string; args: string[]; env: Record<string, string> }>;
    };
    const [server] = Object.values(config.mcpServers);
    const read = [...repoFile(MCP_CONFIG).matchAll(/env\.(SPUR_\w+)/g)].map((m) => m[1]);
    const parseRead = read.filter((name) =>
      ['SPUR_API_URL', 'SPUR_API_KEY', 'SPUR_MCP_ROOT'].includes(name as string),
    );
    expect(sorted(Object.keys(server?.env ?? {}))).toEqual(
      sorted(new Set(parseRead) as Set<string>),
    );
    expect(server?.env.SPUR_API_KEY).toMatch(/EXAMPLE/);
    // The placeholders are well formed: the server would accept them, root folder aside.
    const { SPUR_MCP_ROOT: _root, ...env } = server?.env ?? {};
    expect(parseMcpEnv(env).endpoint.host).toBe('api.example.com');
  });

  it('WP-914 AC4 REQ-MCP-003 the hosted example names the tenant the way the server reads it', () => {
    const hosted = codeBlocks(section(mcp, 'Connect to the hosted server')).find(
      (b) => b.lang === 'json',
    );
    const config = JSON.parse(hosted?.text ?? 'null') as {
      mcpServers: Record<string, { url: string }>;
    };
    const url = new URL(Object.values(config.mcpServers)[0]?.url ?? '');
    expect(url.searchParams.get(TENANT_PARAM)).toBe('acme');
    expect(url.host).toBe('mcp.example.com');
    expect(JSON.stringify(config)).not.toMatch(/token|secret|key/i);
  });

  it('WP-914 AC4 every URL is an example.com host, and no key or secret looks real', () => {
    const blocks = codeBlocks(section(mcp, 'MCP server')).filter((b) => b.lang === 'json');
    expect(blocks.length).toBeGreaterThanOrEqual(2);
    for (const match of mcp.matchAll(/https?:\/\/([^/\s"'`)<>?]+)/g)) {
      const host = (match[1] as string).replace(/:\d+$/, '');
      const ok = host === 'example.com' || host.endsWith('.example.com') || host.startsWith('<');
      expect(ok, host).toBe(true);
    }
    for (const key of mcp.matchAll(/spur_\w+/g)) expect(key[0]).toMatch(/EXAMPLE/);
    expect(mcp).not.toMatch(/(?<![\w-])[A-Za-z0-9_-]{43}(?![\w-])/);
    expect(mcp).not.toMatch(/spur_[0-9a-f]{32}/);
  });
});

describe('WP-914 the rest of the page', () => {
  it('WP-914 REQ-MCP-005 REQ-MCP-009 REQ-MCP-007 the limits the page states equal the code constants', () => {
    const rows = tableUnder(mcp, 'Limits').rows.map((row) => row.map(unquote));
    expect(rows.map((r) => r[1])).toEqual([
      `${PAGE_DEFAULT} by default, at most ${PAGE_MAX}`,
      `${MAX_IDS}`,
      `${CONFIRM_TIMEOUT_MS / 60_000} minutes`,
      `${MAX_PAYLOAD_BYTES / 1024} KiB`,
      `${API_TIMEOUT_MS / 1000} seconds`,
      `${CALLS_PER_MINUTE}`,
      `${MAX_SESSIONS_PER_SUBJECT}`,
      `${SESSION_IDLE_MS / 60_000} minutes`,
    ]);
  });

  it('WP-914 REQ-MCP-006 REQ-MCP-001 the page shows the data block and the protocol version', () => {
    const data = plainText(section(mcp, 'Partner text is data'));
    expect(data).toContain('json spur-data');
    expect(data).toContain(DATA_PREAMBLE.split('.')[1]?.trim() as string);
    expect(plainText(section(mcp, 'MCP server'))).toContain(PINNED_PROTOCOL_VERSION);
  });

  it('WP-914 REQ-MCP-007 REQ-SEC-018 the page says what is never a tool', () => {
    const never = plainText(section(mcp, 'What it never does'));
    for (const word of ['configuration', 'secrets', 'users', 'API keys', 'discard', 'run route']) {
      expect(never, word).toContain(word);
    }
  });

  it('WP-914 REQ-MCP-008 the audit section names the tool call action', () => {
    const audit = plainText(section(mcp, 'Audit'));
    expect(audit).toContain('mcp.tool_call');
  });

  it('WP-914 AC5 the page is published, links to it are real, and the link check passes', () => {
    const build = buildSite(guideDir);
    expect(build.problems).toEqual([]);
    expect(build.index.pages.map((p) => p.source)).toContain('integrate/mcp.md');
    expect(build.files.get('admin/access.html')).toContain(
      '<a href="../integrate/mcp.html">the MCP server</a>',
    );
    expect(build.files.get('concepts.html')).toMatch(/<a href="integrate\/mcp\.html[^"]*">/);
  });

  it('WP-914 the page names no work package, question or change request id, and is not planned', () => {
    expect(mcp).not.toMatch(/\b(WP|Q|CR|ADR)-\d+/);
    expect(mcp).not.toMatch(/^---\n/);
    expect(mcp).not.toMatch(/planned|not written yet/i);
  });
});
