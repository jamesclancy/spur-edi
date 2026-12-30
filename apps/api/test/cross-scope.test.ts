import { createHash, randomUUID } from 'node:crypto';
import { SCOPED_ACTION_MESSAGE, type Sources, scopeSources } from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import {
  CROSS_SCOPE_PATHS,
  crossScopeStack,
  IN_CHANNEL,
  inScope,
  normalized,
  OUT_CHANNEL,
  outOfScope,
  P,
  Q,
  REQUEST_ORIGINS,
  type RequestOrigin,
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
