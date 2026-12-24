import { describe, expect, it } from 'vitest';
import { createContext } from '../src/context.ts';
import { createMockWorld, FIXTURE_IDS as I } from '../src/mocks/fixtures.ts';
import type { DryRunResultShape, RoutesSource } from '../src/sources/index.ts';
import { createMockSources } from '../src/sources/mock.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';
import { stagingKey } from '../src/uploads.ts';
import { run } from './helpers.ts';

// WP-504c: `dryRunRoute` reads through `ctx.sources.routes.dryRun`; the mock source keeps the
// canned answer `pnpm api:mock` serves.

const DRY_RUN = `mutation ($routeId: ID!, $uploadKey: String!) {
  dryRunRoute(routeId: $routeId, uploadKey: $uploadKey) {
    ok documents
    outputs { editype messageType toPartner { id } channel { id } filename preview }
    issues { code severity message recordId path fieldAddr line byteOffset }
    error { code message severity retryable details }
  }
}`;

const SAMPLE = stagingKey(I.tenant[0], 'sample', '01940000-0000-7000-8000-00000000c0df');

/** A stub context whose routes source answers `dryRun` with `answer`, recording its calls. */
function withDryRun(answer: Awaited<ReturnType<RoutesSource['dryRun']>>) {
  const world = createMockWorld();
  const clock = fixedClock();
  const principal = { ...STUB_PRINCIPAL, role: 'developer' as const };
  const sources = createMockSources(world, principal.tenantId, clock, principal.userId);
  const calls: [string, string][] = [];
  sources.routes = {
    ...sources.routes,
    async dryRun(routeId, uploadKey) {
      calls.push([routeId, uploadKey]);
      return answer;
    },
  };
  return { ctx: createContext({ principal, clock, sources, world }), calls };
}

describe('WP-504c dryRunRoute', () => {
  it('AC7 the mock source still serves the canned answer for pnpm api:mock', async () => {
    const result = await run(DRY_RUN, { routeId: I.route[0], uploadKey: SAMPLE });
    expect(result.errors).toBeUndefined();
    expect(result.data?.dryRunRoute).toMatchObject({
      ok: true,
      documents: 1,
      issues: [],
      error: null,
    });
    expect(result.data?.dryRunRoute.outputs.length).toBeGreaterThan(0);
  });

  it('WP-504 AC10 the source result is served with its issues and error', async () => {
    const answer: DryRunResultShape = {
      ok: false,
      documents: 1,
      outputs: [],
      issues: [
        {
          code: 'SEGMENT_UNKNOWN',
          severity: 'error',
          message: 'Unknown segment',
          recordId: 'XYZ',
          path: 'XYZ[1]',
          fieldAddr: null,
          line: 3,
          byteOffset: 40,
        },
      ],
      error: {
        code: 'SEGMENT_UNKNOWN',
        message: 'Unknown segment',
        severity: 'error',
        retryable: false,
        help: null,
        tenantCode: null,
        details: { issueCount: 1 },
      },
    };
    const { ctx, calls } = withDryRun({ ok: answer });
    const result = await run(DRY_RUN, { routeId: I.route[0], uploadKey: SAMPLE }, ctx);
    expect(result.errors).toBeUndefined();
    const { help: _h, tenantCode: _t, ...error } = answer.error ?? {};
    // Enum values are upper case on the wire.
    expect(result.data?.dryRunRoute).toEqual({
      ...answer,
      issues: answer.issues.map((i) => ({ ...i, severity: 'ERROR' })),
      error: { ...error, severity: 'ERROR' },
    });
    expect(calls).toEqual([[I.route[0], SAMPLE]]);
  });

  it('WP-504 AC11 REQ-SEC-001 an upload key of another tenant is a user error on uploadKey', async () => {
    const { ctx, calls } = withDryRun({ errors: [] });
    const foreign = stagingKey(I.tenant[1], 'sample', '01940000-0000-7000-8000-00000000c0df');
    for (const uploadKey of [
      foreign,
      'uploads/mock/sample.edi',
      SAMPLE.replace('sample', 'inbound'),
    ]) {
      const result = await run(DRY_RUN, { routeId: I.route[0], uploadKey }, ctx);
      expect(result.data).toBeNull();
      expect(result.errors?.[0]?.extensions).toMatchObject({
        code: 'BAD_USER_INPUT',
        field: ['uploadKey'],
        reason: 'FIELD_INVALID',
      });
    }
    expect(calls).toEqual([]);
  });

  it('WP-504c an unknown route or another tenant\u2019s route is a user error on routeId', async () => {
    const unknown = '01940000-0000-7000-8000-00000000dead';
    const result = await run(DRY_RUN, { routeId: unknown, uploadKey: SAMPLE });
    expect(result.data).toBeNull();
    expect(result.errors?.[0]?.extensions).toMatchObject({
      code: 'BAD_USER_INPUT',
      field: ['routeId'],
      reason: 'NOT_FOUND',
    });
  });

  it('WP-504c a source error on uploadKey keeps its field', async () => {
    const { ctx } = withDryRun({
      errors: [{ field: ['uploadKey'], code: 'NOT_FOUND', message: 'Nothing was uploaded' }],
    });
    const result = await run(DRY_RUN, { routeId: I.route[0], uploadKey: SAMPLE }, ctx);
    expect(result.errors?.[0]?.message).toBe('Nothing was uploaded');
    expect(result.errors?.[0]?.extensions).toMatchObject({ field: ['uploadKey'] });
  });

  it('WP-504c a source that reports an empty error list is INTERNAL, not a TypeError', async () => {
    const { ctx } = withDryRun({ errors: [] });
    const result = await run(DRY_RUN, { routeId: I.route[0], uploadKey: SAMPLE }, ctx);
    expect(result.data).toBeNull();
    expect(result.errors?.[0]?.extensions?.code).toBe('INTERNAL');
    expect(result.errors?.[0]?.message).toBe('The dry run failed without a reason');
  });

  it('AC4 viewers and operators get FORBIDDEN, developers may call it (section 15)', async () => {
    for (const role of ['viewer', 'operator', 'developer', 'admin'] as const) {
      const principal = { ...STUB_PRINCIPAL, role };
      const ctx = createStubContext(createMockWorld(), fixedClock(), principal);
      const result = await run(DRY_RUN, { routeId: I.route[0], uploadKey: SAMPLE }, ctx);
      const allowed = role === 'developer' || role === 'admin';
      expect(result.errors?.[0]?.extensions?.code, role).toBe(allowed ? undefined : 'FORBIDDEN');
    }
  });
});
