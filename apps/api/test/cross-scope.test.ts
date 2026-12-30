import { createHash, randomUUID } from 'node:crypto';
import { SCOPED_ACTION_MESSAGE, type Sources, scopeSources } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import {
  BUSINESS_REF,
  CONTROL_REF,
  CROSS_SCOPE_PATHS,
  crossScopeStack,
  IN_CHANNEL,
  inScope,
  MCP_ORIGINS,
  normalized,
  OUT_CHANNEL,
  outOfScope,
  P,
  Q,
  REQUEST_ORIGINS,
  type RequestOrigin,
  seededTree,
  type TenantSeed,
  variablesOf,
  WINDOW,
} from './cross-scope-paths.ts';
import { T, U } from './fakes.ts';

// REQ-SEC-015, CR-090, Q-966 (WP-806): the cross-scope suite. Every monitoring query and action
// runs as an operator scoped to partner P against partner Q's data and partnerless data, through
// the API server and the real monitoring sources, and must answer exactly what it answers for
// another tenant's id (the REQ-SEC-001 pattern). See cross-scope-paths.ts for the tables.

const LIST = `query ($first: Int, $after: String, $partnerId: ID) {
  artifacts(filter: { from: "${WINDOW.from}", to: "${WINDOW.to}", partnerId: $partnerId },
            first: $first, after: $after) {
    edges { node { id } } pageInfo { hasNextPage endCursor } } }`;
const STATS = `{ stats(from: "${WINDOW.from}", to: "${WINDOW.to}", bucket: DAY) {
  totals { filesReceived documents filesSent errors } errorsByCode { key count } } }`;

const listIds = (body: { data: { artifacts: { edges: { node: { id: string } }[] } } }) =>
  body.data.artifacts.edges.map((e) => e.node.id).sort();

/**
 * A second origin that shows the extension point: its token is issued to another OAuth client
 * and it sends its own header. Its paths must still pass the in-scope check below, so an origin
 * whose every request is refused fails the suite.
 */
const SECOND_ORIGIN: RequestOrigin = {
  name: 'another client',
  headers: { 'x-spur-test-origin': 'second' },
  claims: { azp: 'spur-test-client' },
};

const cases = [...REQUEST_ORIGINS, SECOND_ORIGIN].flatMap((origin) =>
  CROSS_SCOPE_PATHS.map((path) => ({ origin, path, label: `${path.name} (${origin.name})` })),
);

describe('REQ-SEC-015 WP-806 AC7 cross-scope suite: every path taking an artifact id', () => {
  it.each(cases)(
    'REQ-SEC-015 WP-806 AC2 AC3 AC4 AC7 $label answers an out-of-scope id exactly as another tenant’s id',
    async ({ origin, path }) => {
      const s = await crossScopeStack();
      const theirs = path.outOfScope(s.globex);
      for (const [i, id] of path.outOfScope(s.acme).entries()) {
        const before = await s.tracking.getArtifact(T.acme, id);
        const mine = await s.call(path.document, variablesOf(path, [id]), 'scoped', origin);
        const other = theirs[i] as string;
        const foreign = await s.call(path.document, variablesOf(path, [other]), 'scoped', origin);
        expect(mine.status).toBe(foreign.status);
        expect(normalized(mine.body, id)).toEqual(normalized(foreign.body, other));
        // An action never touches the out-of-scope artifact.
        expect(await s.tracking.getArtifact(T.acme, id)).toEqual(before);
      }
      // The same path works for an artifact in scope, so the answers above are not vacuous.
      const vars = variablesOf(path, [path.inScope(s.acme)]);
      const ok = await s.call(path.document, vars, 'scoped', origin);
      expect(ok.body.errors).toBeUndefined();
      const data = Object.values(ok.body.data)[0] as { errors?: unknown[]; affected?: number };
      expect(data).not.toBeNull();
      if (path.kind === 'action') expect(data.errors).toEqual([]);
    },
  );
});

describe('REQ-SEC-015 REQ-SEC-008 WP-806 AC3 the audit of a bulk action names only what ran', () => {
  const RESEND = `mutation ($ids: [ID!]!) { resendArtifacts(ids: $ids) { run { id } errors { field } } }`;
  const DISCARD = `mutation ($ids: [ID!]!) { discardArtifacts(ids: $ids, reason: "x") { affected } }`;
  const audited = (s: Awaited<ReturnType<typeof crossScopeStack>>, action: string) =>
    s.audits.filter((a) => a.action === action).map((a) => (a.after as { ids: string[] }).ids);
  const mentions = (value: unknown, id: string) =>
    JSON.stringify(value).toLowerCase().includes(id.toLowerCase());

  it('REQ-SEC-015 REQ-SEC-008 a duplicated out-of-scope id, in any case, is never audited as resent', async () => {
    const s = await crossScopeStack();
    const q = s.acme.outFileQ;
    await s.call(RESEND, { ids: [q, q] });
    await s.call(RESEND, { ids: [q, q.toUpperCase()] });
    await s.call(RESEND, { ids: [s.acme.outFileP, q, q.toUpperCase()] });
    expect(audited(s, 'resendArtifacts')).toEqual([[], [], [s.acme.outFileP]]);
    expect(mentions(s.audits, q)).toBe(false);
  });

  it('REQ-SEC-001 REQ-SEC-008 a duplicated unknown or other-tenant id is never audited as resent', async () => {
    const s = await crossScopeStack();
    const unknown = randomUUID();
    const foreign = s.globex.outFileQ;
    await s.call(RESEND, { ids: [unknown, unknown.toUpperCase()] });
    await s.call(RESEND, { ids: [foreign, foreign.toUpperCase()] }, 'unscoped');
    expect(audited(s, 'resendArtifacts')).toEqual([[], []]);
    expect(mentions(s.audits, unknown) || mentions(s.audits, foreign)).toBe(false);
  });

  it('REQ-SEC-015 REQ-SEC-008 discard audits only the in-scope id it discarded', async () => {
    const s = await crossScopeStack();
    const q = s.acme.docQ;
    await s.call(DISCARD, { ids: [q, q.toUpperCase(), s.acme.docP, s.acme.fileN] });
    expect(audited(s, 'discardArtifacts')).toEqual([[s.acme.docP]]);
    expect(mentions(s.audits, q) || mentions(s.audits, s.acme.fileN)).toBe(false);
  });
});

/**
 * The stand-in an earlier version of scope.ts gave an out-of-scope id: a public function of the
 * id, so a caller could list an id beside its own stand-in. Kept here as an attack input.
 */
function publicStandIn(id: string): string {
  const hex = createHash('sha256').update(`spur:scope-hidden:${id.toLowerCase()}`).digest('hex');
  const variant = ((Number.parseInt(hex[16] as string, 16) & 0x3) | 0x8).toString(16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${variant}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The id with every other letter upper-cased: equal to it only after lower-casing. */
const mixedCase = (id: string) =>
  [...id].map((c, i) => (i % 2 === 0 ? c.toUpperCase() : c)).join('');

/** Lists that mix an id `x` with other spellings of it, and with an in-scope id `p`. */
const MIXES: [string, (x: string, p: string) => string[]][] = [
  ['x, X', (x) => [x, x.toUpperCase()]],
  ['X, x, X, mixed case', (x) => [x.toUpperCase(), x, x.toUpperCase(), mixedCase(x)]],
  ['x, public stand-in of x', (x) => [x, publicStandIn(x)]],
  ['public stand-in of X, X, x', (x) => [publicStandIn(x), x.toUpperCase(), x]],
  [
    'p, x, X, public stand-in, P',
    (x, p) => [p, x, x.toUpperCase(), publicStandIn(x), p.toUpperCase()],
  ],
];

type Stack = Awaited<ReturnType<typeof crossScopeStack>>;
/** A seed of placeholder ids, to count the out-of-scope ids of a path before any stack exists. */
const PLACEHOLDER: TenantSeed = {
  runId: 'r',
  fileP: 'fileP',
  docP: 'docP',
  outFileP: 'outFileP',
  outDocQ: 'outDocQ',
  outFileQ: 'outFileQ',
  fileQ: 'fileQ',
  docQ: 'docQ',
  fileN: 'fileN',
};

const bulkCases = CROSS_SCOPE_PATHS.filter((p) => p.kind === 'action').flatMap((path) =>
  MIXES.flatMap(([mix, ids]) =>
    path
      .outOfScope(PLACEHOLDER)
      .map((_, i) => ({ path, mix, ids, i, label: `${path.name} [${mix}] #${i}` })),
  ),
);

describe('REQ-SEC-015 REQ-SEC-008 WP-806 AC2 AC3 a list of spellings of an out-of-scope id', () => {
  it.each(bulkCases)(
    'REQ-SEC-015 REQ-SEC-008 $label answers and audits exactly as another tenant’s id and an unknown id',
    async ({ path, ids, i }) => {
      // Each list runs on a fresh stack, so the in-scope id starts in the same state each time.
      const answer = async (pick: (s: Stack) => string) => {
        const s = await crossScopeStack();
        const x = pick(s);
        const p = path.inScope(s.acme);
        const before = await s.tracking.getArtifact(T.acme, path.outOfScope(s.acme)[i] as string);
        const { status, body } = await s.call(path.document, { ids: ids(x, p) });
        expect(await s.tracking.getArtifact(T.acme, path.outOfScope(s.acme)[i] as string)).toEqual(
          before,
        );
        // Every audited id is the in-scope id: never x, a spelling of it, or a stand-in.
        const audited = s.audits.flatMap((a) => (a.after as { ids?: string[] }).ids ?? []);
        for (const id of audited) expect(id).toBe(p);
        return { status, body: normalized(body, x), audited: audited.length };
      };
      const mine = await answer((s) => path.outOfScope(s.acme)[i] as string);
      const theirs = await answer((s) => path.outOfScope(s.globex)[i] as string);
      const unknown = await answer(() => randomUUID());
      expect(mine).toEqual(theirs);
      expect(mine).toEqual(unknown);
    },
  );
});

describe('REQ-SEC-015 WP-806 AC7 the request origins of the suite', () => {
  it('REQ-SEC-015 an origin may not set an identity claim, so it never changes the caller', async () => {
    const s = await crossScopeStack();
    for (const claims of [{ sub: 'sub-ada' }, { email: 'ada@acme.test' }, { iss: 'x' }]) {
      const origin: RequestOrigin = { name: 'bad', headers: {}, claims };
      await expect(s.call('{ __typename }', {}, 'scoped', origin)).rejects.toThrow(/identity/);
    }
  });
});

describe('REQ-SEC-015 WP-806 AC3 bulk actions of a scoped operator', () => {
  it('REQ-SEC-015 REQ-API-004 WP-806 AC3 a mixed list acts only on the in-scope id, with NOT_FOUND at the others', async () => {
    const s = await crossScopeStack();
    const retry = CROSS_SCOPE_PATHS.find((p) => p.name === 'retryArtifacts');
    if (retry === undefined) throw new Error('no retry path');
    // A changed case must not slip an out-of-scope id past the check: the run functions read
    // ids in lower case, so the upper-case repeat is the same id, listed twice (one error).
    const ids = [s.acme.docQ, s.acme.docP, s.acme.fileN, s.acme.docQ.toUpperCase()];
    const { body } = await s.call(retry.document, { ids });
    expect(body.data.retryArtifacts.run).not.toBeNull();
    expect(body.data.retryArtifacts.errors).toEqual(
      [0, 2].map((i) => ({
        field: ['ids', String(i)],
        code: 'NOT_FOUND',
        message: 'No artifact has this id',
      })),
    );
    // The same list with another tenant's ids in the out-of-scope places answers the same.
    const g = s.globex;
    const foreign = await s.call(retry.document, {
      ids: [g.docQ, s.acme.docP, g.fileN, g.docQ.toUpperCase()],
    });
    const atOthers = (errors: { field: string[] }[]) => errors.filter((e) => e.field[1] !== '1');
    expect(atOthers(foreign.body.data.retryArtifacts.errors)).toEqual(
      body.data.retryArtifacts.errors,
    );
    expect((await s.tracking.getArtifact(T.acme, s.acme.docP))?.status).toBe('queued');
    for (const id of [s.acme.docQ, s.acme.fileN]) {
      expect((await s.tracking.getArtifact(T.acme, id))?.status).toBe('error');
    }
  });

  it('REQ-SEC-015 Q-1036 runRoute, submitInbound and a resend through a chosen channel are refused', async () => {
    const s = await crossScopeStack();
    const before = await s.tracking.getArtifact(T.acme, s.acme.outFileP);
    for (const [document, variables] of [
      ['mutation ($id: ID!) { runRoute(routeId: $id) { run { id } } }', { id: IN_CHANNEL }],
      [
        'mutation ($c: ID!, $k: String!) { submitInbound(channelId: $c, uploadKey: $k) { run { id } } }',
        { c: IN_CHANNEL, k: `t/${T.acme}/uploads/inbound/${randomUUID()}` },
      ],
      [
        'mutation ($ids: [ID!]!, $c: ID) { resendArtifacts(ids: $ids, channelId: $c) { run { id } } }',
        { ids: [s.acme.outFileP], c: OUT_CHANNEL },
      ],
    ] as const) {
      const { body } = await s.call(document, variables);
      expect(body.errors?.[0]).toMatchObject({
        message: SCOPED_ACTION_MESSAGE,
        extensions: { code: 'FORBIDDEN' },
      });
    }
    expect(await s.tracking.getArtifact(T.acme, s.acme.outFileP)).toEqual(before);
  });
});

describe('REQ-SEC-015 WP-806 AC1 AC4 lists and counts of a scoped principal', () => {
  it('REQ-SEC-015 REQ-SRCH-002 WP-806 AC1 AC4 artifacts lists only P’s artifacts, and pages over the scoped set', async () => {
    const s = await crossScopeStack();
    const all = await s.call(LIST, { first: 50 });
    expect(all.body.errors).toBeUndefined();
    expect(listIds(all.body)).toEqual(inScope(s.acme).sort());
    const paged: string[] = [];
    let after: string | null = null;
    for (let n = 0; n < 10; n++) {
      const page = await s.call(LIST, { first: 1, after });
      paged.push(...listIds(page.body));
      if (!page.body.data.artifacts.pageInfo.hasNextPage) break;
      after = page.body.data.artifacts.pageInfo.endCursor;
    }
    expect(paged.sort()).toEqual(inScope(s.acme).sort());
    const filtered = await s.call(LIST, { first: 50, partnerId: Q });
    expect(listIds(filtered.body)).toEqual([]);
    for (const id of outOfScope(s.acme)) expect(JSON.stringify(all.body)).not.toContain(id);
  });

  it('REQ-SEC-015 WP-806 AC1 AC4 AC5 stats count only P’s artifacts; an unscoped member counts all', async () => {
    const s = await crossScopeStack();
    const scoped = await s.call(STATS);
    expect(scoped.body.errors).toBeUndefined();
    expect(scoped.body.data.stats).toEqual({
      totals: { filesReceived: 1, documents: 1, filesSent: 1, errors: 1 },
      errorsByCode: [{ key: 'PARSE_SYNTAX', count: 1 }],
    });
    const unscoped = await s.call(STATS, {}, 'unscoped');
    expect(unscoped.body.data.stats).toEqual({
      totals: { filesReceived: 3, documents: 3, filesSent: 2, errors: 3 },
      errorsByCode: [{ key: 'PARSE_SYNTAX', count: 3 }],
    });
  });

  it('REQ-SEC-015 WP-806 AC2 a trace from an in-scope artifact omits out-of-scope nodes and their edges', async () => {
    const s = await crossScopeStack();
    const doc = `{ trace(artifactId: "${s.acme.docP}") {
      root { id } nodes { id } edges { parentId childId } } }`;
    const scoped = await s.call(doc);
    expect(scoped.body.errors).toBeUndefined();
    const trace = scoped.body.data.trace;
    expect(trace.root).toEqual({ id: s.acme.fileP });
    expect(trace.nodes.map((n: { id: string }) => n.id).sort()).toEqual(inScope(s.acme).sort());
    expect(trace.edges).toHaveLength(2);
    for (const id of outOfScope(s.acme)) expect(JSON.stringify(trace)).not.toContain(id);
    const unscoped = await s.call(doc, {}, 'unscoped');
    expect(unscoped.body.data.trace.nodes).toHaveLength(5);
    expect(unscoped.body.data.trace.edges).toHaveLength(4);
  });

  it('REQ-SEC-015 WP-806 AC5 an unscoped member lists every artifact of the tenant', async () => {
    const s = await crossScopeStack();
    const all = await s.call(LIST, { first: 50 }, 'unscoped');
    expect(listIds(all.body)).toEqual([...inScope(s.acme), ...outOfScope(s.acme)].sort());
  });

  it('REQ-SEC-015 WP-806 AC8 widening the scope applies to the next request', async () => {
    const s = await crossScopeStack();
    expect(listIds((await s.call(LIST, { first: 50 })).body)).toEqual(inScope(s.acme).sort());
    s.repo.scopes.set(`${T.acme}:${U.bob}`, [P, Q]);
    const wider = listIds((await s.call(LIST, { first: 50 })).body);
    expect(wider).toEqual(
      [...inScope(s.acme), s.acme.outDocQ, s.acme.outFileQ, s.acme.fileQ, s.acme.docQ].sort(),
    );
    expect(wider).not.toContain(s.acme.fileN);
  });
});

describe('REQ-SEC-015 WP-806 deliverable 5 one shared helper', () => {
  it('WP-806 AC5 an unscoped principal gets its sources unchanged', () => {
    const sources = {} as Sources;
    expect(scopeSources(sources, {})).toBe(sources);
    // packages/graphql/test/scope.test.ts pins what a scoped principal's wrappers hold.
  });
});

describe('WP-839 AC5 REQ-SEC-015 REQ-MCP-010 a scoped Operator over MCP', () => {
  type Stack = Awaited<ReturnType<typeof crossScopeStack>>;
  const URL_AND_TREE = 'query ($id: ID!) { artifact(id: $id) { id downloadUrl tree } }';
  const PAYLOADS = 'id tree downloadUrl';
  const LINEAGE = `query ($id: ID!) { artifact(id: $id) { ${PAYLOADS}
    parents { ${PAYLOADS} } children { ${PAYLOADS} } } }`;
  // The trace reaches its root (docP's file) twice, as `root` and among `nodes`: one audit entry.
  const TRACE = `query ($id: ID!) { trace(artifactId: $id) {
    root { ${PAYLOADS} } nodes { ${PAYLOADS} } } }`;
  const LIST_PAYLOADS = `{ artifacts(filter: { from: "${WINDOW.from}", to: "${WINDOW.to}" }, first: 50) {
    edges { node { ${PAYLOADS} } } } }`;
  const reads = (s: Stack) => s.audits.filter((a) => a.action === 'mcp.payload_read');
  /** Each payload read as [actor, artifact, field, call id], sorted. */
  const readRows = (s: Stack) =>
    reads(s)
      .map((a) => {
        const after = a.after as { field: string; callId: string | null };
        return [a.actorId, a.entityId, after.field, after.callId];
      })
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
  const rows = (callId: string | null, list: [string, string][]) =>
    list
      .map(([id, field]) => [U.bob, id, field, callId])
      .sort((x, y) => JSON.stringify(x).localeCompare(JSON.stringify(y)));
  const callIdOf = (origin: RequestOrigin) => origin.headers['spur-mcp-call'] ?? null;
  /** The out-of-scope ids and the keys of their stored bytes: none may reach an answer or audit. */
  async function hidden(s: Stack): Promise<string[]> {
    const ids = outOfScope(s.acme);
    const stored = await Promise.all(ids.map((id) => s.tracking.getArtifact(T.acme, id)));
    return [...ids, ...stored.flatMap((a) => (a?.blob === undefined ? [] : [a.blob.key]))];
  }
  const leaked = (value: unknown, secrets: string[]) =>
    secrets.filter((x) => JSON.stringify(value).includes(x));
  const byId = <N extends { id: string }>(nodes: N[]) =>
    [...nodes].sort((a, b) => a.id.localeCompare(b.id));

  it.each(MCP_ORIGINS)(
    'WP-839 AC5 ($name) serves the in-scope tree and URLs through lineage, each audited once',
    async (origin) => {
      const s = await crossScopeStack();
      const { docP, fileP, outFileP } = s.acme;
      const ok = await s.call(LINEAGE, { id: docP }, 'scoped', origin);
      expect(ok.body.errors).toBeUndefined();
      const doc = ok.body.data.artifact;
      expect(doc.tree).toEqual(seededTree(docP));
      expect(doc.downloadUrl).toEqual(expect.any(String));
      expect(doc.parents).toEqual([{ id: fileP, tree: null, downloadUrl: expect.any(String) }]);
      // outDocQ, docP's other child, is out of scope: the lineage never lists it.
      expect(doc.children).toEqual([{ id: outFileP, tree: null, downloadUrl: expect.any(String) }]);
      expect(leaked(ok.body, await hidden(s))).toEqual([]);
      expect(readRows(s)).toEqual(
        rows(callIdOf(origin), [
          [docP, 'Artifact.tree'],
          [docP, 'Artifact.downloadUrl'],
          [fileP, 'Artifact.downloadUrl'],
          [outFileP, 'Artifact.downloadUrl'],
        ]),
      );
    },
  );

  it.each(MCP_ORIGINS)(
    'WP-839 AC5 ($name) serves trace root and node payloads in scope only, each audited once',
    async (origin) => {
      const s = await crossScopeStack();
      const { docP, fileP, outFileP } = s.acme;
      const ok = await s.call(TRACE, { id: docP }, 'scoped', origin);
      expect(ok.body.errors).toBeUndefined();
      const { root, nodes } = ok.body.data.trace;
      const url = expect.any(String);
      expect(root).toEqual({ id: fileP, tree: null, downloadUrl: url });
      expect(byId(nodes)).toEqual(
        byId([
          { id: fileP, tree: null, downloadUrl: url },
          { id: docP, tree: seededTree(docP), downloadUrl: url },
          { id: outFileP, tree: null, downloadUrl: url },
        ]),
      );
      expect(leaked(ok.body, await hidden(s))).toEqual([]);
      expect(readRows(s)).toEqual(
        rows(callIdOf(origin), [
          [docP, 'Artifact.tree'],
          [docP, 'Artifact.downloadUrl'],
          [fileP, 'Artifact.downloadUrl'],
          [outFileP, 'Artifact.downloadUrl'],
        ]),
      );
    },
  );

  it.each(MCP_ORIGINS)(
    'WP-839 AC5 ($name) lists payloads of in-scope artifacts only, audited only for them',
    async (origin) => {
      const s = await crossScopeStack();
      const { docP, fileP, outFileP } = s.acme;
      const ok = await s.call(LIST_PAYLOADS, {}, 'scoped', origin);
      expect(ok.body.errors).toBeUndefined();
      const nodes = ok.body.data.artifacts.edges.map((e: { node: { id: string } }) => e.node);
      const url = expect.any(String);
      expect(byId(nodes)).toEqual(
        byId([
          { id: fileP, tree: null, downloadUrl: url },
          { id: docP, tree: seededTree(docP), downloadUrl: url },
          { id: outFileP, tree: null, downloadUrl: url },
        ]),
      );
      expect(leaked(ok.body, await hidden(s))).toEqual([]);
      expect(readRows(s)).toEqual(
        rows(callIdOf(origin), [
          [docP, 'Artifact.tree'],
          [docP, 'Artifact.downloadUrl'],
          [fileP, 'Artifact.downloadUrl'],
          [outFileP, 'Artifact.downloadUrl'],
        ]),
      );
    },
  );

  it.each(MCP_ORIGINS)(
    'WP-839 AC5 ($name) withholds an out-of-scope tree as another tenant’s, with no audit',
    async (origin) => {
      const s = await crossScopeStack();
      const TREE = 'query ($id: ID!) { artifact(id: $id) { id tree } }';
      for (const [mine, theirs] of [
        [s.acme.outDocQ, s.globex.outDocQ],
        [s.acme.docQ, s.globex.docQ],
      ] as const) {
        const a = await s.call(TREE, { id: mine }, 'scoped', origin);
        const b = await s.call(TREE, { id: theirs }, 'scoped', origin);
        expect(a.body.data.artifact).toBeNull();
        expect(a.status).toBe(b.status);
        expect(normalized(a.body, mine)).toEqual(normalized(b.body, theirs));
      }
      expect(reads(s)).toEqual([]);
      expect(leaked(s.audits, await hidden(s))).toEqual([]);
      // The trees exist: the unscoped admin, over the same origin, is served both.
      const outDocQ = await s.call(TREE, { id: s.acme.outDocQ }, 'unscoped', origin);
      expect(outDocQ.body.data.artifact.tree).toEqual(seededTree(s.acme.outDocQ));
      const lineage = await s.call(LINEAGE, { id: s.acme.docP }, 'unscoped', origin);
      expect(lineage.body.data.artifact.children).toContainEqual({
        id: s.acme.outDocQ,
        tree: seededTree(s.acme.outDocQ),
        downloadUrl: expect.any(String),
      });
    },
  );

  it.each(MCP_ORIGINS)(
    'WP-839 AC5 ($name) refuses the in-scope payloads when the setting is off, with no audit',
    async (origin) => {
      const s = await crossScopeStack();
      s.repo.mcpTenants.delete(T.acme);
      for (const [doc, vars] of [
        [LINEAGE, { id: s.acme.docP }],
        [TRACE, { id: s.acme.docP }],
        [LIST_PAYLOADS, {}],
      ] as const) {
        const r = await s.call(doc, vars, 'scoped', origin);
        const reasons = (r.body.errors ?? []).map(
          (e: { extensions?: { reason?: string } }) => e.extensions?.reason,
        );
        expect(reasons.length).toBeGreaterThan(0);
        expect(new Set(reasons)).toEqual(new Set(['MCP_PAYLOAD_ACCESS_OFF']));
        expect(JSON.stringify(r.body)).not.toContain('seededFor');
      }
      expect(reads(s)).toEqual([]);
    },
  );

  it.each(MCP_ORIGINS)(
    'WP-839 AC5 ($name) reads in-scope payloads, audited, and never reaches an out-of-scope one',
    async (origin) => {
      const s = await crossScopeStack();
      const ok = await s.call(URL_AND_TREE, { id: s.acme.fileP }, 'scoped', origin);
      expect(ok.body.errors).toBeUndefined();
      expect(ok.body.data.artifact.downloadUrl).toEqual(expect.any(String));
      expect(
        reads(s).map((a) => [a.actorId, a.entityId, (a.after as { field: string }).field]),
      ).toEqual([[U.bob, s.acme.fileP, 'Artifact.downloadUrl']]);
      for (const id of [s.acme.fileQ, s.acme.fileN, s.acme.docQ, s.acme.outDocQ]) {
        const mine = await s.call(URL_AND_TREE, { id }, 'scoped', origin);
        expect(mine.body.data.artifact).toBeNull();
        expect(mine.body.errors).toBeUndefined();
      }
      expect(reads(s)).toHaveLength(1);
      expect(JSON.stringify(s.audits)).not.toContain(s.acme.fileQ);
    },
  );
});

// WP-843 AC6: the Trace landing page's operations, as the console sends them
// (apps/web/src/lib/trace-query.ts: TraceSearch and TraceRecentFiles, whose rows share these fields).
const TRACE_SEARCH_ROW = `fragment TraceSearchRow on Artifact { id kind direction status
  businessRef controlRef filename createdAt fromPartner { id code name } toPartner { id code name } }`;
const searchAlias = (alias: string, field: string, include = '') =>
  `${alias}: artifacts(filter: { ${field}: $q, from: $from, to: $to }, first: 20) ${include} {
    pageInfo { hasNextPage } edges { node { ...TraceSearchRow } } }`;
const TRACE_SEARCH = `query TraceSearch($q: String!, $from: DateTime!, $to: DateTime!,
  $byFile: Boolean!, $id: ID!, $byId: Boolean!) {
  ${searchAlias('byRef', 'businessRef')}
  ${searchAlias('byControl', 'controlRef')}
  ${searchAlias('byFile', 'filename', '@include(if: $byFile)')}
  byId: artifact(id: $id) @include(if: $byId) { ...TraceSearchRow } } ${TRACE_SEARCH_ROW}`;
const TRACE_RECENT_FILES = `query TraceRecentFiles($from: DateTime!, $to: DateTime!) {
  artifacts(filter: { kind: FILE, direction: IN, from: $from, to: $to }, first: 10) {
    edges { node { ...TraceSearchRow } } } } ${TRACE_SEARCH_ROW}`;

type Conn = { edges: { node: { id: string } }[] };
const ids = (conn: Conn | undefined) => (conn?.edges ?? []).map((e) => e.node.id).sort();
const searchVars = (q: string, byId = false) => ({ q, ...WINDOW, byFile: true, id: q, byId });

describe('REQ-SEC-015 Q-966 WP-843 AC6 the Trace landing page of a scoped member', () => {
  const searches = [
    { name: 'businessRef', alias: 'byRef', q: BUSINESS_REF },
    { name: 'controlRef', alias: 'byControl', q: CONTROL_REF },
    { name: 'filename', alias: 'byFile', q: 'orders' },
  ] as const;

  it.each(searches)(
    'REQ-SEC-015 Q-966 WP-843 AC6 the $name search lists only P’s artifacts; Ada gets all',
    async ({ alias, q }) => {
      const s = await crossScopeStack();
      const scoped = await s.call(TRACE_SEARCH, searchVars(q));
      expect(scoped.body.errors).toBeUndefined();
      const unscoped = await s.call(TRACE_SEARCH, searchVars(q), 'unscoped');
      expect(unscoped.body.errors).toBeUndefined();
      const all = ids(unscoped.body.data[alias]);
      const mine = ids(scoped.body.data[alias]);
      expect(mine.length).toBeGreaterThan(0);
      expect(mine).toEqual(all.filter((id) => inScope(s.acme).includes(id)));
      // The search does reach out-of-scope artifacts, so the check above is not vacuous.
      expect(all.some((id) => outOfScope(s.acme).includes(id))).toBe(true);
      for (const id of outOfScope(s.acme)) expect(JSON.stringify(scoped.body)).not.toContain(id);
    },
  );

  it('REQ-SEC-015 Q-966 WP-843 AC6 the recent files list holds no Q file and no partnerless file', async () => {
    const s = await crossScopeStack();
    const scoped = await s.call(TRACE_RECENT_FILES, WINDOW);
    expect(scoped.body.errors).toBeUndefined();
    expect(ids(scoped.body.data.artifacts)).toEqual([s.acme.fileP]);
    const unscoped = await s.call(TRACE_RECENT_FILES, WINDOW, 'unscoped');
    expect(ids(unscoped.body.data.artifacts)).toEqual(
      [s.acme.fileP, s.acme.fileQ, s.acme.fileN].sort(),
    );
  });

  it('REQ-SEC-015 REQ-SEC-001 WP-843 AC6 the id lookup answers an out-of-scope id exactly as an unknown one', async () => {
    const s = await crossScopeStack();
    const unknown = randomUUID();
    const none = await s.call(TRACE_SEARCH, searchVars(unknown, true));
    expect(none.body.errors).toBeUndefined();
    expect(none.body.data.byId).toBeNull();
    for (const [i, id] of outOfScope(s.acme).entries()) {
      const mine = await s.call(TRACE_SEARCH, searchVars(id, true));
      expect(normalized(mine.body, id)).toEqual(normalized(none.body, unknown));
      const other = outOfScope(s.globex)[i] as string;
      const foreign = await s.call(TRACE_SEARCH, searchVars(other, true));
      expect(normalized(mine.body, id)).toEqual(normalized(foreign.body, other));
      // Ada finds it, so the null above comes from the scope.
      const ada = await s.call(TRACE_SEARCH, searchVars(id, true), 'unscoped');
      expect(ada.body.data.byId?.id).toBe(id);
    }
    const ok = await s.call(TRACE_SEARCH, searchVars(s.acme.docP, true));
    expect(ok.body.data.byId).toMatchObject({ id: s.acme.docP, businessRef: BUSINESS_REF });
  });
});
