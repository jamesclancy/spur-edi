import type { Role } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import { startedIds } from '../src/schema/runs.ts';
import { DISCARDED_EVENT_CODE } from '../src/sources/index.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { run } from './helpers.ts';

// WP-504b: the actions call `ctx.sources.actions`; these run them over the mock world.

const UNKNOWN = '01940000-0000-7000-8000-00000000dead';
const inboundKey = (tenant: string) =>
  `t/${tenant}/uploads/inbound/01940000-0000-7000-8000-00000000c0e1`;

function ctxAs(role: Role, world = createMockWorld()) {
  return createStubContext(world, fixedClock(), { ...STUB_PRINCIPAL, role });
}

const ACTIONS: [string, string, Record<string, unknown>][] = [
  ['runRoute', 'mutation ($id: ID!) { runRoute(routeId: $id) { run { id } } }', { id: I.route[0] }],
  [
    'submitInbound',
    'mutation ($c: ID!, $k: String!) { submitInbound(channelId: $c, uploadKey: $k) { run { id } } }',
    { c: I.channel[1], k: inboundKey(I.tenant[0]) },
  ],
  [
    'retryArtifacts',
    'mutation ($ids: [ID!]!) { retryArtifacts(ids: $ids) { run { id } } }',
    { ids: [I.artifact[5]] },
  ],
  [
    'reprocessArtifacts',
    'mutation ($ids: [ID!]!) { reprocessArtifacts(ids: $ids) { run { id } } }',
    { ids: [I.artifact[0]] },
  ],
  [
    'resendArtifacts',
    'mutation ($ids: [ID!]!) { resendArtifacts(ids: $ids) { run { id } } }',
    { ids: [I.artifact[4]] },
  ],
  [
    'discardArtifacts',
    'mutation ($ids: [ID!]!) { discardArtifacts(ids: $ids, reason: "dup") { affected } }',
    { ids: [I.artifact[5]] },
  ],
];

describe('monitoring actions over the mock world (WP-504b)', () => {
  it.each(ACTIONS)('section 15 WP-504 AC12 viewers get FORBIDDEN on %s', async (_, doc, vars) => {
    const result = await run(doc, vars, ctxAs('viewer'));
    expect(result.errors?.[0]?.extensions?.code).toBe('FORBIDDEN');
  });

  it.each(ACTIONS)('section 15 WP-504 AC12 operators can call %s', async (field, doc, vars) => {
    const result = await run(doc, vars, ctxAs('operator'));
    expect(result.errors).toBeUndefined();
    expect(result.data?.[field]).not.toBeNull();
  });

  it('REQ-API-004 WP-504 AC5 retryArtifacts reports an unknown id at its index and starts the rest', async () => {
    const result = await run(
      'mutation ($ids: [ID!]!) { retryArtifacts(ids: $ids) { run { trigger status counts { pending } } errors { field code } } }',
      { ids: [UNKNOWN, I.artifact[5]] },
      ctxAs('operator'),
    );
    expect(result.data?.retryArtifacts).toEqual({
      run: { trigger: 'RETRY', status: 'RUNNING', counts: { pending: 1 } },
      errors: [{ field: ['ids', '0'], code: 'NOT_FOUND' }],
    });
  });

  it('REQ-API-004 an empty id list is a UserError on ids', async () => {
    const result = await run(
      'mutation { reprocessArtifacts(ids: []) { run { id } errors { field } } }',
      {},
      ctxAs('operator'),
    );
    expect(result.data?.reprocessArtifacts).toEqual({ run: null, errors: [{ field: ['ids'] }] });
  });

  it('REQ-SEC-008 WP-504 AC7 discardArtifacts moves queued and error artifacts, records the reason and one audit event', async () => {
    const world = createMockWorld();
    const ctx = ctxAs('operator', world);
    const ids = [I.artifact[5], I.artifact[8], I.artifact[0], UNKNOWN];
    const result = await run(
      'mutation ($ids: [ID!]!) { discardArtifacts(ids: $ids, reason: " Duplicate file ") { affected errors { field code } } }',
      { ids },
      ctx,
    );
    expect(result.data?.discardArtifacts).toEqual({
      affected: 2,
      errors: [
        { field: ['ids', '2'], code: 'ILLEGAL_TRANSITION' },
        { field: ['ids', '3'], code: 'NOT_FOUND' },
      ],
    });
    const data = world.data[I.tenant[0]];
    const byId = (id: string | undefined) => data?.artifacts.find((a) => a.id === id);
    expect(byId(I.artifact[5])?.status).toBe('discarded');
    expect(byId(I.artifact[8])?.status).toBe('discarded');
    expect(byId(I.artifact[0])?.status).toBe('ok');
    expect(byId(I.artifact[5])?.events.at(-1)).toMatchObject({
      code: DISCARDED_EVENT_CODE,
      data: { reason: 'Duplicate file' },
    });
    const audits = data?.auditEvents.filter((e) => e.action === 'discardArtifacts') ?? [];
    expect(audits).toHaveLength(1);
    expect(audits[0]?.after).toEqual({
      ids: [I.artifact[5], I.artifact[8]],
      reason: 'Duplicate file',
    });
  });

  it('REQ-SEC-008 WP-504b AC4 resendArtifacts writes one audit event naming the ids and the run', async () => {
    const world = createMockWorld();
    const result = await run(
      'mutation ($ids: [ID!]!, $c: ID) { resendArtifacts(ids: $ids, channelId: $c) { run { id trigger } errors { field } } }',
      { ids: [I.artifact[4], UNKNOWN], c: I.channel[2] },
      ctxAs('operator', world),
    );
    const payload = result.data?.resendArtifacts;
    expect(payload.run.trigger).toBe('RESEND');
    expect(payload.errors).toEqual([{ field: ['ids', '1'] }]);
    const audits =
      world.data[I.tenant[0]]?.auditEvents.filter((e) => e.action === 'resendArtifacts') ?? [];
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ entityType: 'run', entityId: payload.run.id });
    expect(audits[0]?.after).toEqual({
      runId: payload.run.id,
      ids: [I.artifact[4]],
      channelId: I.channel[2],
    });
  });

  it('REQ-SEC-001 WP-504 AC11 submitInbound refuses an upload key of another tenant or purpose', async () => {
    const doc =
      'mutation ($k: String!) { submitInbound(channelId: "' +
      I.channel[1] +
      '", uploadKey: $k) { run { id } errors { field code } } }';
    const other = `t/${I.tenant[1]}/uploads/inbound/01940000-0000-7000-8000-00000000c0e1`;
    const sample = `t/${I.tenant[0]}/uploads/sample/01940000-0000-7000-8000-00000000c0e1`;
    for (const k of [other, sample]) {
      const result = await run(doc, { k }, ctxAs('operator'));
      expect(result.data?.submitInbound).toEqual({
        run: null,
        errors: [{ field: ['uploadKey'], code: 'FIELD_INVALID' }],
      });
    }
  });

  it('REQ-API-009 WP-504 AC6 runRoute and submitInbound return MANUAL runs at once', async () => {
    const ctx = ctxAs('operator');
    const route = await run(
      'mutation ($id: ID!) { runRoute(routeId: $id) { run { trigger status } } }',
      { id: I.route[0] },
      ctx,
    );
    expect(route.data?.runRoute.run).toEqual({ trigger: 'MANUAL', status: 'RUNNING' });
    const submitted = await run(
      'mutation ($k: String!) { submitInbound(channelId: "' +
        I.channel[1] +
        '", uploadKey: $k) { run { trigger status } } }',
      { k: inboundKey(I.tenant[0]) },
      ctx,
    );
    expect(submitted.data?.submitInbound.run).toEqual({ trigger: 'MANUAL', status: 'RUNNING' });
  });
});

describe('REQ-SEC-008 startedIds names only ids a bulk action ran (WP-806 review)', () => {
  const at = (i: number) => ({ field: ['ids', String(i)], code: 'NOT_FOUND', message: 'x' });
  const A = '01940000-0000-7000-8000-00000000000a';

  it('REQ-SEC-008 REQ-SEC-015 a duplicated unknown id is reported once, at its first index, and never started', () => {
    expect(startedIds([UNKNOWN, UNKNOWN], [at(0)])).toEqual([]);
    expect(startedIds([UNKNOWN, UNKNOWN.toUpperCase()], [at(0)])).toEqual([]);
    expect(startedIds([A, UNKNOWN, UNKNOWN.toUpperCase()], [at(1)])).toEqual([A]);
  });

  it('REQ-SEC-008 an id started under two spellings is named once, in lower case', () => {
    expect(startedIds([A.toUpperCase(), A], [])).toEqual([A]);
    expect(startedIds([UNKNOWN, A, A], [at(0)])).toEqual([A]);
  });
});
