import type { Artifact } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { FEATURES, unsupported } from '../src/features.ts';
import { graphqlAnswer } from '../src/local/api.ts';
import { createLocalTarget } from '../src/local/target.ts';
import { loadScenarios, type Scenario } from '../src/manifest.ts';
import { type RunOptions, runScenario } from '../src/runner.ts';
import type { ArtifactView, GraphqlAnswer, Role, Session, Target } from '../src/target.ts';
import { tempRoot, v2, writeScenario } from './helpers.ts';

// WP-314l: `action` steps (CR-037 section 9) against a fake API: target resolution, the mutation
// each action calls as its role, and the outcome checks. The ids, keys and reason below must never
// reach a report (AC7).

const REASON = 'REASON-TEXT-4711';
const IDS = { file: 'ID-FILE-0001', other: 'ID-FILE-0002', route: 'ID-ROUTE-01', run: 'ID-RUN-01' };

function fakeTime() {
  let t = 1_000_000;
  return {
    pollMs: 100,
    clock: { now: () => new Date(t) },
    sleep: async (ms: number) => {
      t += Math.max(0, ms);
      await new Promise((resolve) => setImmediate(resolve));
    },
  } satisfies RunOptions;
}

interface Sent {
  role: Role;
  op: string;
  variables: Record<string, unknown>;
}

type Answer = (variables: Record<string, unknown>, role: Role) => GraphqlAnswer;

/** The minimum role of each mutation (section 15, as packages/graphql sets `authScopes`). */
const MINIMUM: Record<string, Role> = {
  HoldoutRetry: 'operator',
  HoldoutReprocess: 'operator',
  HoldoutResend: 'operator',
  HoldoutDiscard: 'operator',
  HoldoutRunRoute: 'operator',
  HoldoutPublish: 'developer',
  HoldoutTestChannel: 'developer',
};
const RANK: Record<Role, number> = { viewer: 0, operator: 1, developer: 2, admin: 3 };

const ok = (data: unknown): GraphqlAnswer => ({ data, errors: [] });
const running = (field: string) => () =>
  ok({ [field]: { run: { id: IDS.run, status: 'RUNNING' }, errors: [] } });

/** A fake API behind `Session.graphql`: refuses a role below the minimum with FORBIDDEN. */
function fakeTarget(
  over: Record<string, Answer> = {},
  artifacts: ArtifactView[] = [
    {
      id: IDS.file,
      kind: 'file',
      direction: 'out',
      status: 'error',
      stage: 'enveloped',
      ackState: 'none',
      channel: 'retail-out',
      filename: 'out.edi',
    },
    {
      id: IDS.other,
      kind: 'file',
      direction: 'in',
      status: 'ok',
      stage: 'received',
      ackState: 'none',
      channel: 'in',
      filename: 'bad.edi',
    },
  ],
) {
  const sent: Sent[] = [];
  let polls = 0;
  const answers: Record<string, Answer> = {
    HoldoutRoutes: () => ok({ routes: [{ id: IDS.route, code: 'orders' }] }),
    HoldoutMappings: () => ok({ mappings: [{ id: 'ID-MAP-01', code: 'orders-to-json' }] }),
    HoldoutChannelIds: () =>
      ok({
        channels: [
          { id: 'ID-CH-OUT', code: 'retail-out' },
          { id: 'ID-CH-ALT', code: 'alt-out' },
          { id: 'ID-CH-IN', code: 'in' },
        ],
      }),
    HoldoutRetry: running('retryArtifacts'),
    HoldoutReprocess: running('reprocessArtifacts'),
    HoldoutResend: running('resendArtifacts'),
    HoldoutRunRoute: running('runRoute'),
    HoldoutDiscard: (v) =>
      ok({ discardArtifacts: { affected: (v.ids as string[]).length, errors: [] } }),
    HoldoutPublish: () => ok({ publishMapping: { mapping: { id: 'ID-MAP-01' }, errors: [] } }),
    HoldoutTestChannel: () => ok({ testChannel: { ok: true, errorCode: null } }),
    HoldoutActionRun: () => ok({ run: { id: IDS.run, status: ++polls > 1 ? 'OK' : 'RUNNING' } }),
    ...over,
  };
  const session: Session = {
    tenantId: 't',
    outboundChannels: [],
    async drop() {},
    async outbound() {
      return [];
    },
    async artifacts() {
      return artifacts;
    },
    async graphql(role, query, variables) {
      const op = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? '';
      sent.push({ role, op, variables });
      const minimum = MINIMUM[op];
      if (minimum !== undefined && RANK[role] < RANK[minimum]) {
        return { errors: ['FORBIDDEN'] };
      }
      const answer = answers[op];
      return answer === undefined ? { errors: ['NOPE'] } : answer(variables, role);
    },
    async close() {},
  };
  const target: Target = { open: async () => session, close: async () => {} };
  /** The mutations sent, without the runner's own reads. */
  const actions = () => sent.filter((s) => MINIMUM[s.op] !== undefined);
  return { target, sent, actions };
}

async function scenario(steps: unknown[], over: Record<string, unknown> = {}): Promise<Scenario> {
  const root = await tempRoot();
  await writeScenario(root, 'act', v2({ steps, expect: {}, timeBudgetSeconds: 30, ...over }));
  const [loaded] = await loadScenarios(root);
  return loaded as Scenario;
}

const run = (target: Target, s: Scenario) => runScenario(target, s, fakeTime());

/** Nothing secret in a result: no id, key or reason (AC7). */
function expectNoLeak(result: unknown) {
  const text = JSON.stringify(result);
  for (const leak of [...Object.values(IDS), REASON, 'ID-CH-', 'ID-MAP-', 'spur_']) {
    expect(text).not.toContain(leak);
  }
}

describe('WP-314l operator actions through the API', () => {
  it('WP-314l feature gate: step action is switched on', async () => {
    expect(FEATURES['step action']).toBe(true);
    const s = await scenario([{ do: 'action', action: 'runRoute', target: { route: 'orders' } }]);
    expect(unsupported(s.manifest)).toEqual([]);
  });

  it('WP-314l AC1 retry as an operator passes the matching artifacts ids and waits for the run to reach ok', async () => {
    const fake = fakeTarget();
    const s = await scenario([
      {
        do: 'action',
        action: 'retry',
        target: { match: { kind: 'file', direction: 'out', channel: 'retail-out' } },
        as: 'operator',
      },
    ]);
    const result = await run(fake.target, s);
    expect(result).toMatchObject({ passed: true, symptoms: [] });
    expect(fake.actions()).toEqual([
      { role: 'operator', op: 'HoldoutRetry', variables: { ids: [IDS.file] } },
    ]);
    // The run was polled until it left RUNNING.
    expect(fake.sent.filter((c) => c.op === 'HoldoutActionRun')).toHaveLength(2);
  });

  it('WP-314l AC2 resend with channel resolves the channel code to its id', async () => {
    const fake = fakeTarget();
    const s = await scenario([
      {
        do: 'action',
        action: 'resend',
        target: { match: { filename: 'out.edi' } },
        channel: 'alt-out',
        as: 'operator',
      },
    ]);
    expect(await run(fake.target, s)).toMatchObject({ passed: true });
    expect(fake.actions()).toEqual([
      {
        role: 'operator',
        op: 'HoldoutResend',
        variables: { ids: [IDS.file], channelId: 'ID-CH-ALT' },
      },
    ]);
  });

  it('WP-314l AC3 discard by a viewer expecting forbidden passes; by an operator it is sent with the reason', async () => {
    const fake = fakeTarget();
    const s = await scenario([
      {
        do: 'action',
        action: 'discard',
        target: { match: { filename: 'bad.edi' } },
        reason: REASON,
        as: 'viewer',
        expect: 'forbidden',
      },
      {
        do: 'action',
        action: 'discard',
        target: { match: { filename: 'bad.edi' } },
        reason: REASON,
        as: 'operator',
      },
    ]);
    const result = await run(fake.target, s);
    expect(result).toMatchObject({ passed: true });
    expect(fake.actions().map((a) => [a.role, a.op, a.variables])).toEqual([
      ['viewer', 'HoldoutDiscard', { ids: [IDS.other], reason: REASON }],
      ['operator', 'HoldoutDiscard', { ids: [IDS.other], reason: REASON }],
    ]);
  });

  it('WP-314l AC3 AC7 discard by a viewer expecting ok fails naming the step, action, role and outcome only', async () => {
    const fake = fakeTarget();
    const s = await scenario([
      {
        do: 'action',
        action: 'discard',
        target: { match: { filename: 'bad.edi' } },
        reason: REASON,
        as: 'viewer',
      },
    ]);
    const result = await run(fake.target, s);
    expect(result).toMatchObject({ passed: false, step: 1 });
    expect(result.symptoms[0]).toBe(
      'step 1 (action): discard as viewer: it was refused with FORBIDDEN, expected ok',
    );
    expectNoLeak(result);
  });

  it('WP-314l AC4 runRoute resolves the route code and waits for the manual run', async () => {
    const fake = fakeTarget();
    const s = await scenario([{ do: 'action', action: 'runRoute', target: { route: 'orders' } }]);
    expect(await run(fake.target, s)).toMatchObject({ passed: true });
    expect(fake.actions()).toEqual([
      { role: 'admin', op: 'HoldoutRunRoute', variables: { id: IDS.route } },
    ]);
  });

  it('WP-314l AC5 publishMapping by a developer passes; by an operator it is forbidden', async () => {
    const fake = fakeTarget();
    const s = await scenario([
      {
        do: 'action',
        action: 'publishMapping',
        target: { mapping: 'orders-to-json' },
        as: 'developer',
      },
      {
        do: 'action',
        action: 'publishMapping',
        target: { mapping: 'orders-to-json' },
        as: 'operator',
        expect: 'forbidden',
      },
    ]);
    expect(await run(fake.target, s)).toMatchObject({ passed: true });
    expect(fake.actions().map((a) => [a.role, a.op, a.variables])).toEqual([
      ['developer', 'HoldoutPublish', { id: 'ID-MAP-01' }],
      ['operator', 'HoldoutPublish', { id: 'ID-MAP-01' }],
    ]);
  });

  it('WP-314l AC5 a FORBIDDEN user error of publishMapping counts as forbidden (SPEC-Q-525)', async () => {
    const fake = fakeTarget({
      HoldoutPublish: () =>
        ok({ publishMapping: { mapping: null, errors: [{ code: 'FORBIDDEN' }] } }),
    });
    const s = await scenario([
      {
        do: 'action',
        action: 'publishMapping',
        target: { mapping: 'orders-to-json' },
        as: 'developer',
        expect: 'forbidden',
      },
    ]);
    expect(await run(fake.target, s)).toMatchObject({ passed: true });
  });

  it('WP-314l AC6 testChannel answering ok false with CHANNEL_AUTH passes test-failed with that code (REQ-CH-005)', async () => {
    const fake = fakeTarget({
      HoldoutTestChannel: () => ok({ testChannel: { ok: false, errorCode: 'CHANNEL_AUTH' } }),
    });
    const pass = await scenario([
      {
        do: 'action',
        action: 'testChannel',
        target: { channel: 'in' },
        expect: 'test-failed',
        code: 'CHANNEL_AUTH',
      },
    ]);
    expect(await run(fake.target, pass)).toMatchObject({ passed: true });
    expect(fake.actions()).toEqual([
      { role: 'admin', op: 'HoldoutTestChannel', variables: { id: 'ID-CH-IN' } },
    ]);

    const wrongCode = await scenario([
      {
        do: 'action',
        action: 'testChannel',
        target: { channel: 'in' },
        expect: 'test-failed',
        code: 'CHANNEL_UNREACHABLE',
      },
    ]);
    const failed = await run(fake.target, wrongCode);
    expect(failed.symptoms[0]).toBe(
      'step 1 (action): testChannel as admin: the test failed (CHANNEL_AUTH), expected test-failed with CHANNEL_UNREACHABLE',
    );
    const expectedOk = await scenario([
      { do: 'action', action: 'testChannel', target: { channel: 'in' } },
    ]);
    expect((await run(fake.target, expectedOk)).symptoms[0]).toBe(
      'step 1 (action): testChannel as admin: the test failed (CHANNEL_AUTH), expected ok',
    );
  });

  it('WP-314l refused with an optional code reads the user errors; run-error reads the run', async () => {
    const fake = fakeTarget({
      HoldoutReprocess: () =>
        ok({ reprocessArtifacts: { run: null, errors: [{ code: 'ILLEGAL_TRANSITION' }] } }),
      HoldoutActionRun: () => ok({ run: { id: IDS.run, status: 'ERROR' } }),
    });
    const s = await scenario([
      {
        do: 'action',
        action: 'reprocess',
        target: { match: { filename: 'bad.edi' } },
        as: 'operator',
        expect: 'refused',
        code: 'ILLEGAL_TRANSITION',
      },
      {
        do: 'action',
        action: 'reprocess',
        target: { match: { filename: 'bad.edi' } },
        expect: 'refused',
      },
      { do: 'action', action: 'runRoute', target: { route: 'orders' }, expect: 'run-error' },
    ]);
    expect(await run(fake.target, s)).toMatchObject({ passed: true });

    const wrong = await scenario([
      {
        do: 'action',
        action: 'reprocess',
        target: { match: { filename: 'bad.edi' } },
        expect: 'refused',
        code: 'NOT_FOUND',
      },
    ]);
    expect((await run(fake.target, wrong)).symptoms[0]).toBe(
      'step 1 (action): reprocess as admin: it was refused (ILLEGAL_TRANSITION), expected refused with NOT_FOUND',
    );
    const runFails = await scenario([
      { do: 'action', action: 'runRoute', target: { route: 'orders' } },
    ]);
    expect((await run(fake.target, runFails)).symptoms[0]).toBe(
      'step 1 (action): runRoute as admin: its run ended error, expected ok',
    );
  });

  it('WP-314l a run that never finishes fails the step at the time budget', async () => {
    const fake = fakeTarget({
      HoldoutActionRun: () => ok({ run: { id: IDS.run, status: 'RUNNING' } }),
    });
    const s = await scenario([{ do: 'action', action: 'runRoute', target: { route: 'orders' } }], {
      timeBudgetSeconds: 5,
    });
    const result = await run(fake.target, s);
    expect(result.symptoms[0]).toBe(
      'step 1 (action): runRoute as admin: its run did not finish within 5 s, expected ok',
    );
  });

  it('WP-314l target resolution: no match, a count that does not hold and an unknown code fail the step', async () => {
    const fake = fakeTarget();
    const none = await scenario([
      { do: 'action', action: 'retry', target: { match: { filename: 'missing.edi' } } },
    ]);
    expect((await run(fake.target, none)).symptoms[0]).toBe(
      'step 1 (action): retry as admin: 0 artifacts matching filename=missing.edi, expected at least 1',
    );
    const count = await scenario([
      { do: 'action', action: 'retry', target: { match: { kind: 'file' }, count: 1 } },
    ]);
    expect((await run(fake.target, count)).symptoms[0]).toBe(
      'step 1 (action): retry as admin: 2 artifacts matching kind=file, expected 1',
    );
    const both = await scenario([
      { do: 'action', action: 'retry', target: { match: { kind: 'file' }, count: 2 } },
    ]);
    expect(await run(fake.target, both)).toMatchObject({ passed: true });
    expect(fake.actions().at(-1)?.variables).toEqual({ ids: [IDS.file, IDS.other] });
    const route = await scenario([{ do: 'action', action: 'runRoute', target: { route: 'nope' } }]);
    expect((await run(fake.target, route)).symptoms[0]).toBe(
      'step 1 (action): runRoute as admin: the configuration has no route nope',
    );
    expect(fake.actions().filter((a) => a.op === 'HoldoutRunRoute')).toEqual([]);
  });

  it('WP-314l run-error on an action that starts no run, and a target without API access, fail the step', async () => {
    const fake = fakeTarget();
    const s = await scenario([
      {
        do: 'action',
        action: 'publishMapping',
        target: { mapping: 'orders-to-json' },
        expect: 'run-error',
      },
    ]);
    expect((await run(fake.target, s)).symptoms[0]).toBe(
      'step 1 (action): publishMapping as admin: expected run-error, but publishMapping starts no run',
    );
    const session = await fake.target.open({
      name: 'x',
      bundle: new Uint8Array(),
      secrets: {},
      channels: [],
    });
    const bare: Target = {
      open: async () => ({ ...session, graphql: undefined }),
      close: async () => {},
    };
    const r = await scenario([{ do: 'action', action: 'runRoute', target: { route: 'orders' } }]);
    expect((await run(bare, r)).symptoms[0]).toBe(
      'step 1 (action): runRoute as admin: the target cannot act through the API',
    );
  });

  it('WP-314l AC7 an API failure names codes only, never the error message', async () => {
    const fake = fakeTarget({ HoldoutRetry: () => ({ errors: ['INTERNAL_SERVER_ERROR'] }) });
    const s = await scenario([
      { do: 'action', action: 'retry', target: { match: { filename: 'out.edi' } }, as: 'operator' },
    ]);
    const result = await run(fake.target, s);
    expect(result.symptoms[0]).toBe(
      'step 1 (action): retry as operator: the API failed (INTERNAL_SERVER_ERROR), expected ok',
    );
    expectNoLeak(result);
  });
});

describe('WP-314l the local target acts with the key of each role', () => {
  it('WP-314l REQ-SEC-005 Session.graphql sends the role key of the scenario tenant and reads codes only', async () => {
    const auths: (string | null)[] = [];
    let runPolls = 0;
    const answers: Record<string, unknown> = {
      HoldoutUpload: { createUpload: { uploadKey: 'k', url: 'http://blobs/put', headers: {} } },
      HoldoutPreview: { previewConfigImport: { diffHash: 'h' } },
      HoldoutApply: { applyConfigImport: { run: { id: 'r', status: 'OK' }, errors: [] } },
      HoldoutChannels: { channels: [] },
    };
    const fetchFn = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === 'http://blobs/put') return new Response(null, { status: 200 });
      const body = JSON.parse(String(init?.body)) as { query: string };
      const op = /(?:query|mutation)\s+(\w+)/.exec(body.query)?.[1] ?? '';
      if (op === 'HoldoutRun') runPolls++;
      if (op === 'HoldoutDiscard') {
        auths.push(new Headers(init?.headers).get('authorization'));
        return Response.json({
          errors: [{ message: 'secret detail', extensions: { code: 'FORBIDDEN' } }],
        });
      }
      return Response.json({ data: answers[op] });
    };
    const target = createLocalTarget({
      apiUrl: 'http://api/graphql',
      fetch: fetchFn,
      createTenant: async () => ({
        tenantId: 't1',
        key: 'spur_admin',
        keys: { admin: 'spur_admin', viewer: 'spur_viewer', operator: 'spur_operator' },
      }),
      startWorker: async () => ({
        stop: async () => {},
        artifacts: async (): Promise<Artifact[]> => [],
      }),
    });
    const session = await target.open({
      name: 's',
      bundle: new Uint8Array([1]),
      secrets: {},
      channels: [],
    });
    const q = 'mutation HoldoutDiscard($ids: [ID!]!) { x }';
    expect(await session.graphql?.('viewer', q, { ids: ['a'] })).toEqual({
      data: undefined,
      errors: ['FORBIDDEN'],
    });
    await session.graphql?.('admin', q, { ids: ['a'] });
    await expect(session.graphql?.('developer', q, {})).rejects.toThrow(
      'the scenario tenant has no developer key',
    );
    expect(auths).toEqual(['Bearer spur_viewer', 'Bearer spur_admin']);
    expect(runPolls).toBe(0);
    await session.close();
    await target.close();
  });

  it('WP-314l graphqlAnswer fails safely when the API does not answer', async () => {
    await expect(
      graphqlAnswer('http://api', 'k', 'mutation HoldoutRetry { x }', {}, async () => {
        throw new Error('ECONNREFUSED with detail');
      }),
    ).rejects.toThrow('the API did not answer HoldoutRetry');
  });
});
