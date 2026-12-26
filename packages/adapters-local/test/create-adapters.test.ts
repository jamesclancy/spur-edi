import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import { compileMapping } from '@spur/script-runtime';
import { describe, expect, it } from 'vitest';
import {
  createAdapters,
  MemorySearchIndex,
  parseAdapterEnv,
  TestClock,
  type TrackingChangeRecord,
} from '../src/index.ts';

describe('REQ-ARC-002 createAdapters', () => {
  it('REQ-ARC-002 memory returns an instance for every port in this package', async () => {
    const set = createAdapters('memory', {});
    expect(Object.keys(set).sort()).toEqual(
      [
        'blobs',
        'clock',
        'configSnapshots',
        'consumer',
        'mailer',
        'queue',
        'schedules',
        'scripts',
        'search',
        'secrets',
        'tokens',
        'tracking',
      ].sort(),
    );
    for (const adapter of Object.values(set)) expect(adapter).toBeTypeOf('object');
    expect(set.consumer).toBe(set.queue);
    expect(set.search).toBeInstanceOf(MemorySearchIndex);
    expect(set.clock.now()).toBeInstanceOf(Date);
  });

  it('REQ-CON-006 CR-037 memory uses a clock passed in for every adapter that reads the time', async () => {
    const clock = new TestClock('2026-06-01T10:00:00.000Z');
    const set = createAdapters('memory', {}, { clock });
    expect(set.clock).toBe(clock);
    const artifact = await set.tracking.createArtifact('0190a000-0000-7000-8000-00000000000b', {
      id: '0190a000-0000-7000-8000-0000000000a1',
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: '0190a000-0000-7000-8000-0000000000b1',
    });
    expect(artifact.createdAt).toBe('2026-06-01T10:00:00.000Z');
    const url = await set.blobs.presignGet('k', 60);
    expect(url).toContain(String(Date.parse('2026-06-01T10:01:00.000Z') / 1000));
  });

  it('REQ-CON-003 memory reads static tokens from the environment', async () => {
    const principal = {
      kind: 'user',
      subject: 'oidc|bob',
      tenantId: '0190a000-0000-7000-8000-00000000000b',
      role: 'admin',
      scopes: [],
    };
    const set = createAdapters('memory', {
      SPUR_STATIC_TOKENS: JSON.stringify({ 'bob-token-0000000001': principal }),
    });
    expect(await set.tokens.verify('bob-token-0000000001')).toEqual(principal);
  });

  it('REQ-CON-003 invalid environment values fail Zod validation with a readable message', () => {
    expect(() => createAdapters('memory', { SPUR_QUEUE_POLL_MS: 'soon' })).toThrow(
      /Invalid adapter environment: SPUR_QUEUE_POLL_MS: /,
    );
    expect(() => createAdapters('memory', { SPUR_PRESIGN_BASE_URL: 'not a url' })).toThrow(
      expect.objectContaining({ name: 'SpurError', code: 'CONFIG_INVALID' }),
    );
    expect(() => parseAdapterEnv({ SPUR_STATIC_TOKENS: '{oops' })).toThrow(
      /SPUR_STATIC_TOKENS: must be a JSON object/,
    );
    expect(() => parseAdapterEnv({ SPUR_STATIC_TOKENS: '{"short":{}}' })).toThrow(
      /SPUR_STATIC_TOKENS/,
    );
    expect(() => createAdapters('cloud' as 'memory', {})).toThrow(/SPUR_RUNTIME must be/);
  });

  it('REQ-ARC-002 local points to the adapters-aws entry and aws names what is missing', () => {
    expect(() => createAdapters('local', {})).toThrow(
      expect.objectContaining({
        code: 'CONFIG_INVALID',
        message: expect.stringMatching(/createLocalStackAdapters from @spur\/adapters-aws/),
      }),
    );
    expect(() => createAdapters('aws', {})).toThrow(/createAwsAdapters from @spur\/adapters-aws/);
  });

  it('REQ-ARC-002 AC12 the memory scripts port runs a compiled mapping', async () => {
    const { scripts } = createAdapters('memory', {});
    const compiled = await compileMapping({
      entry: {
        path: 'mapping.ts',
        source: mapping(
          `    const out = ctx.newDoc();\n    out.add('h', { po: inn.value('BGM', '1004') });\n    return out;`,
        ),
      },
    });
    if (!compiled.ok) throw new Error('compile failed');
    const session = await scripts.open(DEFAULT_SCRIPT_LIMITS);
    try {
      const result = await session.run(
        { ...compiled, kind: 'mapping', mappingVersionId: '0190a000-0000-7000-8000-0000000000b1' },
        scriptInput(),
        fakeScriptHost(),
      );
      expect(result.outcome).toEqual({ kind: 'ok' });
      // The WP-203 prelude: a new document's root has rec = its message type (Q-029).
      expect(result.outputs[0]?.tree).toEqual({
        rec: 'acme_order_v1',
        f: {},
        c: [{ rec: 'h', f: { po: 'PO-1' } }],
      });
    } finally {
      await session.close();
    }
  });
});

describe('Q-280 createAdapters onTrackingChange', () => {
  const TENANT = '0190a000-0000-7000-8000-000000000001';
  const ARTIFACT = {
    id: '0190a000-0000-7000-8000-0000000000a1',
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: '0190a000-0000-7000-8000-0000000000b1',
  } as const;

  it('Q-280 AC3 REQ-ARC-002 memory hands the writes of its own tracking store to the hook', async () => {
    const seen: TrackingChangeRecord[][] = [];
    const set = createAdapters('memory', {}, { onTrackingChange: (records) => seen.push(records) });
    // Building the set makes no tracking change.
    expect(seen).toEqual([]);
    await set.tracking.createArtifact(TENANT, ARTIFACT);
    const records = seen.flat();
    expect(records.length).toBeGreaterThan(0);
    expect(records.some((r) => r.eventName === 'INSERT' && r.newImage?.id === ARTIFACT.id)).toBe(
      true,
    );
  });

  it('Q-280 AC3 REQ-ARC-002 memory without the hook tracks as before', async () => {
    const set = createAdapters('memory', {});
    await set.tracking.createArtifact(TENANT, ARTIFACT);
    expect(await set.tracking.getArtifact(TENANT, ARTIFACT.id)).toMatchObject({ id: ARTIFACT.id });
  });

  it('Q-280 AC3 REQ-ARC-002 local and aws still throw CONFIG_INVALID with the hook', () => {
    const onTrackingChange = () => undefined;
    for (const runtime of ['local', 'aws'] as const) {
      expect(() => createAdapters(runtime, {}, { onTrackingChange })).toThrow(
        expect.objectContaining({ code: 'CONFIG_INVALID' }),
      );
    }
  });
});
