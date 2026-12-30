import {
  FIXTURE_IDS,
  mockOperations,
  ROOT_SCOPE_CLASSES,
  SCOPED_ACTION_MESSAGE,
  SCOPED_FIELD_MESSAGE,
  schema,
} from '@spur/graphql';
import { describe, expect, it } from 'vitest';
import {
  crossScopeStack,
  inScope,
  KEY_ORIGIN,
  Q,
  REQUEST_ORIGINS,
  WINDOW,
} from './cross-scope-paths.ts';
import { T, U } from './fakes.ts';

// REQ-SEC-015, CR-090, Q-966 (WP-807): the cross-scope suite for config, counter, audit, admin
// and run paths. Requests go through the API server as Bob, an operator of acme scoped to one
// partner, under every request origin of cross-scope-paths.ts (console, MCP, Bob's API key).
// The config areas are the mock world's: acme is its first fixture tenant.

type Stack = Awaited<ReturnType<typeof crossScopeStack>>;
const [, globex, initech] = FIXTURE_IDS.partner;
const otherTenantPartner = FIXTURE_IDS.partner[3];
const scopeBobTo = (s: Stack, scope: string[]) => s.repo.scopes.set(`${T.acme}:${U.bob}`, scope);

const forbiddenOps = mockOperations(schema).filter(
  (o) =>
    ROOT_SCOPE_CLASSES[`${o.kind === 'query' ? 'Query' : 'Mutation'}.${o.field}`] === 'forbidden',
);
const refusal = (body: { errors?: { message: string; extensions?: { code?: string } }[] }) => ({
  message: body.errors?.[0]?.message,
  code: body.errors?.[0]?.extensions?.code,
});

describe('REQ-SEC-015 WP-807 AC2 AC5 every forbidden query and mutation field, through the API', () => {
  it.each(REQUEST_ORIGINS)(
    'REQ-SEC-015 WP-807 AC2 ($name) each forbidden field answers FORBIDDEN to the scoped operator',
    async (origin) => {
      const s = await crossScopeStack();
      expect(forbiddenOps.length).toBeGreaterThan(60);
      for (const op of forbiddenOps) {
        const { body } = await s.call(op.document, op.variables, 'scoped', origin);
        const expected = ['runRoute', 'submitInbound'].includes(op.field)
          ? SCOPED_ACTION_MESSAGE
          : SCOPED_FIELD_MESSAGE;
        expect({ field: op.field, ...refusal(body) }).toEqual({
          field: op.field,
          message: expected,
          code: 'FORBIDDEN',
        });
      }
      // Nothing a refused mutation names was written: no audit entry at all.
      expect(s.audits).toEqual([]);
    },
  );

  it('REQ-SEC-015 WP-807 AC6 the unscoped admin is not refused for a scope on any of them', async () => {
    const s = await crossScopeStack();
    for (const op of forbiddenOps) {
      const { body } = await s.call(op.document, op.variables, 'unscoped');
      const messages = (body.errors ?? []).map((e: { message: string }) => e.message);
      expect(messages).not.toContain(SCOPED_FIELD_MESSAGE);
      expect(messages).not.toContain(SCOPED_ACTION_MESSAGE);
    }
  });
});

describe('REQ-SEC-015 WP-807 AC2 partners of a scoped member, through the API', () => {
  const PARTNERS = '{ partners(first: 50) { edges { node { id envelopeProfiles { id } } } } }';
  const PARTNER = 'query ($id: ID!) { partner(id: $id) { id code } }';

  it.each(REQUEST_ORIGINS)(
    'REQ-SEC-015 WP-807 AC2 ($name) partners lists only the scope; another partner reads as another tenant’s',
    async (origin) => {
      const s = await crossScopeStack();
      scopeBobTo(s, [globex]);
      const list = await s.call(PARTNERS, {}, 'scoped', origin);
      expect(list.body.errors).toBeUndefined();
      expect(list.body.data.partners.edges).toEqual([
        { node: { id: globex, envelopeProfiles: [{ id: FIXTURE_IDS.envelopeProfile[0] }] } },
      ]);
      const foreign = await s.call(PARTNER, { id: otherTenantPartner }, 'scoped', origin);
      const mine = await s.call(PARTNER, { id: initech }, 'scoped', origin);
      expect(mine.status).toBe(foreign.status);
      expect(mine.body).toEqual(foreign.body);
      expect(mine.body.data.partner).toBeNull();
      const own = await s.call(PARTNER, { id: globex.toUpperCase() }, 'scoped', origin);
      expect(own.body.errors).toBeUndefined();
    },
  );
});

describe('REQ-SEC-015 WP-807 runs and the config of an artifact (WP-806 follow-up)', () => {
  const ARTIFACT = (selection: string) =>
    `query ($id: ID!) { artifact(id: $id) { id ${selection} } }`;

  it.each(REQUEST_ORIGINS)(
    'REQ-SEC-015 WP-807 ($name) runs, run, and an artifact’s route, channel and run counts are FORBIDDEN',
    async (origin) => {
      const s = await crossScopeStack();
      const id = s.acme.fileP;
      for (const [document, variables] of [
        ['{ runs(first: 5) { edges { node { id } } } }', {}],
        ['query ($id: ID!) { run(id: $id) { id } }', { id: s.acme.runId }],
        [ARTIFACT('channel { id }'), { id }],
        [ARTIFACT('route { id }'), { id }],
        [ARTIFACT('mappingVersion { id }'), { id }],
        [ARTIFACT('run { id route { id } }'), { id }],
        [ARTIFACT('run { id counts { ok error } }'), { id }],
      ] as const) {
        const { body } = await s.call(document, variables, 'scoped', origin);
        expect(refusal(body)).toEqual({ message: SCOPED_FIELD_MESSAGE, code: 'FORBIDDEN' });
      }
      // The run of an in-scope artifact still reads: its id, trigger and status only.
      const ok = await s.call(ARTIFACT('run { id trigger status }'), { id }, 'scoped', origin);
      expect(ok.body.errors).toBeUndefined();
      expect(ok.body.data.artifact.run.id).toBe(s.acme.runId);
    },
  );

  it('REQ-SEC-015 WP-807 AC6 the unscoped admin reads runs and the counts of every artifact', async () => {
    const s = await crossScopeStack();
    const { body } = await s.call(
      '{ runs(first: 5) { edges { node { id counts { error } } } } }',
      {},
      'unscoped',
    );
    expect(body.errors).toBeUndefined();
    expect(body.data.runs.edges).toEqual([{ node: { id: s.acme.runId, counts: { error: 3 } } }]);
  });
});

describe('REQ-SEC-015 Q-071 Q-1037 WP-807 AC3 a key created by a scoped operator', () => {
  const LIST = `{ artifacts(filter: { from: "${WINDOW.from}", to: "${WINDOW.to}" }, first: 50) {
    edges { node { id } } } }`;
  const ids = async (s: Stack, who: 'scoped' | 'key') => {
    const { body } = await s.call(LIST, {}, 'scoped', who === 'key' ? KEY_ORIGIN : undefined);
    expect(body.errors).toBeUndefined();
    return body.data.artifacts.edges.map((e: { node: { id: string } }) => e.node.id).sort();
  };

  it('REQ-SEC-015 WP-807 AC3 sees only the scope, narrows with its creator at once, and never exceeds them', async () => {
    const s = await crossScopeStack();
    expect(await ids(s, 'key')).toEqual(inScope(s.acme).sort());
    // Narrowing the creator's scope (P to Q) narrows the key on its next request.
    scopeBobTo(s, [Q]);
    const narrowed = await ids(s, 'key');
    expect(narrowed).toEqual([s.acme.fileQ, s.acme.docQ, s.acme.outDocQ, s.acme.outFileQ].sort());
    expect(narrowed).toEqual(await ids(s, 'scoped'));
    // Clearing the creator's scope gives the key exactly what the creator now has, no more.
    s.repo.scopes.delete(`${T.acme}:${U.bob}`);
    expect(await ids(s, 'key')).toEqual(await ids(s, 'scoped'));
    // A scope that names no partner of the tenant refuses the key, as it refuses its creator.
    scopeBobTo(s, []);
    const refused = await s.call(LIST, {}, 'scoped', KEY_ORIGIN);
    expect(refused.body.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
    expect(JSON.stringify(refused.body)).not.toContain(s.acme.fileP);
  });

  it('REQ-SEC-015 WP-807 AC3 a key whose creator is scoped is refused config like its creator', async () => {
    const s = await crossScopeStack();
    const { body } = await s.call('{ channels { id } }', {}, 'scoped', KEY_ORIGIN);
    expect(refusal(body)).toEqual({ message: SCOPED_FIELD_MESSAGE, code: 'FORBIDDEN' });
  });
});
