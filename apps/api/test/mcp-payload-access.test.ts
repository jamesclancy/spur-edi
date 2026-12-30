import { randomUUID } from 'node:crypto';
import { OidcTokenVerifier } from '@spur/adapters-local';
import { FIXTURE_IDS, MCP_PAYLOAD_ACCESS_OFF, MCP_SETTING_CHANGE_MESSAGE } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import { createAuthenticator } from '../src/auth.ts';
import { parseApiEnv } from '../src/config.ts';
import {
  AUDIENCE,
  clock,
  FakeRepo,
  FakeUserinfo,
  gql,
  hashOf,
  ISSUER,
  keys,
  sign,
  T,
  testServer,
  U,
} from './fakes.ts';

// WP-839 through the API harness (CR-094, Q-957, REQ-MCP-004, REQ-MCP-010): how the API tells an
// MCP request without trusting the client, each rule on its own, and the bypass attempts. The
// field guard itself is covered over every payload field by
// packages/graphql/test/mcp-payload-access.test.ts.

const DOCUMENT = FIXTURE_IDS.artifact[1] as string;
/** An operation of the MCP server's manifest. */
const MCP_TREE = 'query McpTree($id: ID!) { artifact(id: $id) { id tree } }';
const MCP_URL = 'query McpDownload($id: ID!) { artifact(id: $id) { id downloadUrl } }';
/** The console's operation, from the web manifest. */
const CONSOLE_TREE = 'query ConsoleTree($id: ID!) { artifact(id: $id) { id tree downloadUrl } }';
const MCP_CLIENT = 'spur-mcp-hosted';

const vars = { id: DOCUMENT };
const byHash = (text: string) => ({ documentId: `sha256:${hashOf(text)}` });
const mcpHeaders = (call: string = randomUUID(), tool = 'get_document_tree') => ({
  'spur-mcp-tool': tool,
  'spur-mcp-call': call,
});
const operator = async (claims: Record<string, unknown> = {}) => ({
  authorization: `Bearer ${await sign({ sub: 'sub-bob', email: 'bob@acme.test', ...claims })}`,
  'x-spur-tenant': T.acme,
});

function server(
  options: {
    production?: boolean;
    on?: boolean;
    clientIds?: readonly string[];
    repo?: FakeRepo;
  } = {},
) {
  const repo = options.repo ?? new FakeRepo();
  if (options.on === true) repo.mcpTenants.add(T.acme);
  const s = testServer({
    repo,
    production: options.production ?? true,
    documents: [CONSOLE_TREE],
    mcpDocuments: [MCP_TREE, MCP_URL],
    mcpClientIds: options.clientIds ?? [MCP_CLIENT],
  });
  const events = (action: string) =>
    (s.world.data[T.acme]?.auditEvents ?? []).filter((e) => e.action === action);
  return { ...s, events };
}

type Body = {
  data?: Record<string, unknown> | null;
  errors?: { extensions?: Record<string, unknown> }[];
};
const reasons = (body: Body) => body.errors?.map((e) => e.extensions?.reason ?? e.extensions?.code);
const treeOf = (body: Body) =>
  (body.data?.artifact as { tree?: unknown } | null | undefined)?.tree ?? null;

describe('WP-839 AC2 CR-094 MCP request detection, each rule on its own', () => {
  it('WP-839 AC2 rule 1: an ad-hoc document with the Spur-Mcp headers is an MCP request', async () => {
    const { yoga } = server({ production: false });
    const { body } = await gql(
      yoga,
      CONSOLE_TREE,
      { ...(await operator()), ...mcpHeaders() },
      vars,
    );
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF, MCP_PAYLOAD_ACCESS_OFF]);
    expect(treeOf(body)).toBeNull();
  });

  it('WP-839 AC2 rule 2: an MCP manifest document sent with no headers is an MCP request', async () => {
    const { yoga, events } = server();
    const { body } = await gql(yoga, byHash(MCP_TREE), await operator(), vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
    expect(treeOf(body)).toBeNull();
    expect(events('artifact.view')).toEqual([]);
  });

  it('WP-839 AC2 rule 3: a token issued to the MCP app client is an MCP request with no headers', async () => {
    const { yoga } = server({ production: false });
    const headers = await operator({ client_id: MCP_CLIENT });
    const { body } = await gql(yoga, CONSOLE_TREE, headers, vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF, MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 rule 3: the azp claim names the client when client_id is absent', async () => {
    const { yoga } = server({ production: false });
    const { body } = await gql(yoga, CONSOLE_TREE, await operator({ azp: MCP_CLIENT }), vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF, MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-819 Q-1059 a token accepted through an MCP client id in aud is an MCP request, whatever client_id says', async () => {
    // As apps/api wiring builds the verifier: the MCP client ids are audiences too.
    const repo = new FakeRepo();
    const verifier = new OidcTokenVerifier({
      issuer: ISSUER,
      audience: AUDIENCE,
      mcpClientIds: [MCP_CLIENT],
      keys,
      clock,
    });
    const { yoga } = testServer({
      repo,
      mcpClientIds: [MCP_CLIENT],
      authenticator: createAuthenticator({
        verifier,
        repo,
        clock,
        userinfo: new FakeUserinfo(),
        profiles: repo,
        mfaPolicy: repo,
      }),
    });
    for (const claims of [
      { aud: MCP_CLIENT, client_id: 'spur-web' },
      { aud: [MCP_CLIENT] },
      { aud: [MCP_CLIENT], azp: 'spur-web' },
    ]) {
      const { body } = await gql(yoga, CONSOLE_TREE, await operator(claims), vars);
      expect(reasons(body), JSON.stringify(claims)).toEqual([
        MCP_PAYLOAD_ACCESS_OFF,
        MCP_PAYLOAD_ACCESS_OFF,
      ]);
    }
  });

  it("WP-839 AC2 the console's document is served as before, with its download audit", async () => {
    const { yoga, events } = server();
    const { body } = await gql(yoga, byHash(CONSOLE_TREE), await operator(), vars);
    expect(body.errors).toBeUndefined();
    expect(treeOf(body)).toEqual({ segments: [] });
    expect(events('artifact.download')).toHaveLength(1);
    expect(events('mcp.payload_read')).toEqual([]);
  });

  it('WP-839 AC2 a token of another client is a console request', async () => {
    const { yoga } = server({ production: false });
    const { body } = await gql(yoga, CONSOLE_TREE, await operator({ client_id: 'spur-web' }), vars);
    expect(body.errors).toBeUndefined();
  });

  it('WP-839 AC2 SPUR_MCP_CLIENT_IDS is a comma-separated list, empty by default', () => {
    const base = { SPUR_DATABASE_URL: 'postgres://spur@127.0.0.1:1/spur' };
    expect(parseApiEnv(base).SPUR_MCP_CLIENT_IDS).toEqual([]);
    expect(
      parseApiEnv({ ...base, SPUR_MCP_CLIENT_IDS: ' spur-mcp , other ,' }).SPUR_MCP_CLIENT_IDS,
    ).toEqual(['spur-mcp', 'other']);
  });
});

describe('WP-839 AC2 CR-094 bypass attempts', () => {
  it('WP-839 AC2 the MCP manifest document by bare hex hash, no headers, is still MCP', async () => {
    const { yoga } = server();
    const { body } = await gql(yoga, { documentId: hashOf(MCP_TREE) }, await operator(), vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 the MCP manifest document as an APQ hash, no headers, is still MCP', async () => {
    const { yoga } = server();
    const response = await yoga.fetch('http://api.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await operator()) },
      body: JSON.stringify({
        variables: vars,
        extensions: { persistedQuery: { version: 1, sha256Hash: hashOf(MCP_TREE) } },
      }),
    });
    expect(reasons((await response.json()) as Body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 the MCP manifest text sent as an ad-hoc document, no headers, is still MCP', async () => {
    const { yoga } = server({ production: false });
    const { body } = await gql(yoga, MCP_TREE, await operator(), vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 a document in both manifests counts as MCP', async () => {
    const repo = new FakeRepo();
    const s = testServer({
      repo,
      production: true,
      documents: [MCP_TREE],
      mcpDocuments: [MCP_TREE],
    });
    const { body } = await gql(s.yoga, byHash(MCP_TREE), await operator(), vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 headers written in another case still mark the request', async () => {
    const { yoga } = server({ production: false });
    const headers = { 'SPUR-MCP-TOOL': 'get_document', 'Spur-Mcp-Call': randomUUID() };
    const { body } = await gql(yoga, CONSOLE_TREE, { ...(await operator()), ...headers }, vars);
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF, MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 a lone MCP header is refused with 400, never served as a console request', async () => {
    const { yoga } = server({ production: false });
    const lones: Record<string, string>[] = [
      { 'spur-mcp-tool': 'get_document' },
      { 'spur-mcp-call': randomUUID() },
    ];
    for (const lone of lones) {
      const { status, body } = await gql(
        yoga,
        CONSOLE_TREE,
        { ...(await operator()), ...lone },
        vars,
      );
      expect(status).toBe(400);
      expect(body.data ?? null).toBeNull();
    }
  });

  it('WP-839 AC2 an API key sending an MCP manifest document is still MCP', async () => {
    const repo = new FakeRepo();
    repo.memberships.push({ tenantId: T.acme, userId: U.ada, role: 'admin' });
    const { yoga } = server({ repo });
    const { body } = await gql(
      yoga,
      byHash(MCP_TREE),
      { 'x-api-key': repo.rawKeys.adminByAdmin },
      vars,
    );
    expect(reasons(body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
  });

  it('WP-839 AC2 a batched request is not served, so a console document cannot carry an MCP one', async () => {
    const { yoga } = server({ production: false });
    const response = await yoga.fetch('http://api.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(await operator()) },
      body: JSON.stringify([
        { query: CONSOLE_TREE, variables: vars },
        { query: MCP_TREE, variables: vars },
      ]),
    });
    expect(response.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(await response.json())).not.toContain('segments');
  });
});

describe('WP-839 AC1 Q-957 an MCP request never changes the setting', () => {
  const SET =
    'mutation SetMcp($enabled: Boolean!) { setTenantMcpPayloadAccess(enabled: $enabled) { tenant { id } } }';
  const admin = async (claims: Record<string, unknown> = {}) => ({
    authorization: `Bearer ${await sign(claims)}`,
    'x-spur-tenant': T.acme,
  });
  const refusal = (body: Body) =>
    body.errors?.map((e) => [e.extensions?.code, (e as { message?: string }).message]);
  const REFUSED = [['FORBIDDEN', MCP_SETTING_CHANGE_MESSAGE]];

  it('WP-839 AC1 rule 1: an Admin request with the Spur-Mcp headers is refused', async () => {
    const { yoga, events } = server({ production: false });
    const { body } = await gql(
      yoga,
      SET,
      { ...(await admin()), ...mcpHeaders() },
      { enabled: true },
    );
    expect(refusal(body)).toEqual(REFUSED);
    expect(events('setTenantMcpPayloadAccess')).toEqual([]);
  });

  it('WP-839 AC1 rule 2: the mutation sent as an MCP manifest document, with no headers, is refused', async () => {
    const s = testServer({ production: true, mcpDocuments: [SET] });
    const { body } = await gql(s.yoga, byHash(SET), await admin(), { enabled: true });
    expect(refusal(body)).toEqual(REFUSED);
  });

  it('WP-839 AC1 rule 3: an Admin token of the MCP app client, with no headers, is refused', async () => {
    const { yoga } = server({ production: false });
    for (const claims of [{ client_id: MCP_CLIENT }, { azp: MCP_CLIENT }]) {
      const { body } = await gql(yoga, SET, await admin(claims), { enabled: false });
      expect(refusal(body)).toEqual(REFUSED);
    }
  });

  it('WP-839 AC1 the console request is not refused as an MCP request', async () => {
    const { yoga } = server({ production: false });
    const { body } = await gql(yoga, SET, await admin(), { enabled: true });
    expect(refusal(body) ?? []).not.toContainEqual(REFUSED[0]);
  });
});

describe('WP-839 AC3 AC4 setting on, per request', () => {
  it('WP-839 AC3 REQ-MCP-010 an Operator gets the tree and one mcp.payload_read entry with the call id', async () => {
    const { yoga, events } = server({ on: true });
    const call = randomUUID();
    const { body } = await gql(
      yoga,
      byHash(MCP_TREE),
      { ...(await operator()), ...mcpHeaders(call) },
      vars,
    );
    expect(body.errors).toBeUndefined();
    expect(treeOf(body)).toEqual({ segments: [] });
    expect(
      events('mcp.payload_read').map((e) => [e.actorId, e.entityType, e.entityId, e.after]),
    ).toEqual([[U.bob, 'artifact', DOCUMENT, { field: 'Artifact.tree', callId: call }]]);
    // The tool call itself is audited as before (WP-815).
    expect(events('mcp.tool_call')).toHaveLength(1);
  });

  it('WP-839 AC3 REQ-MCP-010 a Viewer key is refused with the setting on', async () => {
    const { yoga, repo, events } = server({ on: true });
    const { body } = await gql(
      yoga,
      byHash(MCP_TREE),
      { 'x-api-key': repo.rawKeys.viewerByAdmin },
      vars,
    );
    expect((body as Body).errors?.map((e) => [e.extensions?.code, e.extensions?.reason])).toEqual([
      ['FORBIDDEN', undefined],
    ]);
    expect(events('mcp.payload_read')).toEqual([]);
  });

  it('WP-839 AC4 REQ-MCP-010 turning the setting off makes the very next MCP request refuse', async () => {
    const { yoga, repo } = server({ on: true });
    const first = await gql(yoga, byHash(MCP_URL), await operator(), vars);
    expect(first.body.errors).toBeUndefined();
    repo.mcpTenants.delete(T.acme);
    const next = await gql(yoga, byHash(MCP_URL), await operator(), vars);
    expect(reasons(next.body)).toEqual([MCP_PAYLOAD_ACCESS_OFF]);
    repo.mcpTenants.add(T.acme);
    const again = await gql(yoga, byHash(MCP_URL), await operator(), vars);
    expect(again.body.errors).toBeUndefined();
  });

  it("WP-839 AC1 Tenant.mcpPayloadAccess reads the caller's tenants only", async () => {
    const { yoga } = server({ on: true, production: false });
    const ada = { authorization: `Bearer ${await sign()}`, 'x-spur-tenant': T.acme };
    const { body } = await gql(
      yoga,
      '{ me { memberships { tenant { id mcpPayloadAccess } } } }',
      ada,
    );
    expect(body.data.me.memberships.map((m: { tenant: unknown }) => m.tenant)).toEqual([
      { id: T.acme, mcpPayloadAccess: true },
      { id: T.globex, mcpPayloadAccess: false },
    ]);
  });
});

describe('WP-839 AC7 REQ-CON-008 no payload content in logs or audit', () => {
  it('WP-839 AC7 neither the log lines nor the audit entries of an MCP payload read hold content', async () => {
    const { yoga, logger, events } = server({ on: true });
    const tree = await gql(
      yoga,
      byHash(MCP_TREE),
      { ...(await operator()), ...mcpHeaders() },
      vars,
    );
    const url = await gql(yoga, byHash(MCP_URL), { ...(await operator()), ...mcpHeaders() }, vars);
    const downloadUrl = (url.body.data.artifact as { downloadUrl: string }).downloadUrl;
    expect(treeOf(tree.body)).toEqual({ segments: [] });
    expect(downloadUrl).toMatch(/^http/);
    const logged = JSON.stringify(logger.lines);
    const audited = JSON.stringify(events('mcp.payload_read'));
    for (const text of [logged, audited]) {
      expect(text).not.toContain('segments');
      expect(text).not.toContain(downloadUrl);
    }
    expect(events('mcp.payload_read')).toHaveLength(2);
  });
});
