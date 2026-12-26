// WP-714: envelope override hooks on merged files (Q-748 option 2, REQ-SCR-012, REQ-ENG-040..047).
// The flush job runs the profile's hook once per batch, on its first member, in one hook session.
import type { CompleteEnvelopeSettings, MergePolicy } from '@spur/domain';
import type { CompiledEnvelopeProfile, ScriptOutputDocument } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { createRunFunctions } from '../../src/index.ts';
import {
  EDIFACT_SETTINGS,
  edifactOrder,
  type HookCounts,
  overrideBundle,
  profile,
  withHookRuntime,
  X12_SETTINGS,
  x12Order,
} from '../envelope/support.ts';
import { TENANT, type World } from '../framework/support.ts';
import { BUYER } from '../parse/support.ts';
import { publish } from '../translate/support.ts';
import {
  batchFileOf,
  batchOf,
  deliveredFiles,
  engine,
  mergeWorld,
  outboundDocuments,
  processAll,
  pumpAll,
  receiveRun,
  segments,
  waitFor,
} from './support.ts';

const HOOK = { mapping: 'ENV' };
const PER_RUN: MergePolicy = { kind: 'per-run' };
const WINDOW: MergePolicy = { kind: 'window', windowSeconds: 60 };

/** The hook sets ISA06 to the order number of the document it sees. */
const ORDER_HOOK = `return { ISA06: doc.value('ZHD', 'ZHD01') ?? 'none', GS02: 'HOOKAPP' };`;

const x12Hooked = (): CompiledEnvelopeProfile =>
  profile('p-x12', {
    ...X12_SETTINGS,
    overrideHook: HOOK,
    overridableFields: ['ISA06', 'GS02'],
  } satisfies CompleteEnvelopeSettings);

const numbered = () => {
  let n = 0;
  return () => [x12Order(`PO-${String(++n).padStart(3, '0')}`)];
};

/** A merging world with the hook `body` published; `profiles` replace the envelope profiles. */
async function hookedMergeWorld(
  policy: MergePolicy,
  outputs: () => ScriptOutputDocument[],
  body: string,
  profiles: CompiledEnvelopeProfile[] = [x12Hooked()],
): Promise<World & HookCounts> {
  const world = await mergeWorld(policy, outputs, profiles);
  const { mappingBundles } = await world.adapters.configSnapshots.current(TENANT);
  await publish(world, { mappingBundles: [...mappingBundles, await overrideBundle('ENV', body)] });
  return withHookRuntime(world);
}

const field = (text: string, tag: string, index: number) =>
  segments(text).find((s) => s[0] === tag)?.[index];
const orders = (text: string) => segments(text).flatMap((s) => (s[0] === 'ZHD' ? [s[1]] : []));
const counter = (world: World, level: string) =>
  world.adapters.tracking.getCounter(TENANT, `ctl:x12:${level}:${BUYER}`);

describe('WP-714 override hooks at flush time', () => {
  it('Q-748 WP-714 AC1 a window batch opened before its profile got a hook flushes with the overrides', async () => {
    const world = withHookRuntime(await mergeWorld(WINDOW, numbered()));
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    // The batch is open; now the profile gets its hook.
    const { mappingBundles } = await world.adapters.configSnapshots.current(TENANT);
    await publish(world, {
      mappingBundles: [...mappingBundles, await overrideBundle('ENV', ORDER_HOOK)],
      envelopeProfiles: [x12Hooked()],
    });
    await waitFor(world, handlers, 70, 10);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    expect(field(file?.text ?? '', 'ISA', 6)).toBe('PO-001         ');
    expect(field(file?.text ?? '', 'GS', 2)).toBe('HOOKAPP');
    expect(world.hookRuns()).toBe(1);
  });

  it('Q-748 WP-714 AC2 a per-run batch gets the fields of its first member; the hook runs once', async () => {
    const world = await hookedMergeWorld(
      PER_RUN,
      () => [x12Order('PO-001'), x12Order('PO-002'), x12Order('PO-003')],
      ORDER_HOOK,
    );
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    const text = file?.text ?? '';
    // The file keeps member order, so its first document is the batch's first member.
    const [first] = orders(text);
    expect(orders(text)).toHaveLength(3);
    expect(field(text, 'ISA', 6)).toBe(first?.padEnd(15, ' '));
    expect(field(text, 'GS', 2)).toBe('HOOKAPP');
    expect(world.hookRuns()).toBe(1);
  });

  it('Q-748 WP-714 AC2 a window batch of two runs gets the fields of its first member; the hook runs once', async () => {
    const world = await hookedMergeWorld(WINDOW, numbered(), ORDER_HOOK);
    const { handlers, delivered } = engine(world.deps);
    await processAll(world, (await receiveRun(world)).ids);
    await waitFor(world, handlers, 30);
    await processAll(world, (await receiveRun(world)).ids);
    await waitFor(world, handlers, 40, 10);
    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    const text = file?.text ?? '';
    expect(orders(text).sort()).toEqual(['PO-001', 'PO-002']);
    expect(field(text, 'ISA', 6)).toBe(orders(text)[0]?.padEnd(15, ' '));
    expect(world.hookRuns()).toBe(1);
  });

  it.each([
    ['throws', `throw new Error('no region');`, { code: 'MAPPING_ERROR' }],
    [
      'calls ctx.fail',
      `return ctx.fail('NO_DIVISION', 'No division');`,
      { code: 'MAPPING_FAILED', tenantCode: 'NO_DIVISION' },
    ],
  ])(
    'Q-748 WP-714 AC2 a hook that %s fails the merged file with its code',
    async (_, body, error) => {
      const world = await hookedMergeWorld(PER_RUN, numbered(), body);
      const { handlers, delivered } = engine(world.deps);
      const { ids } = await receiveRun(world);
      expect(await processAll(world, ids)).toEqual([]);
      await pumpAll(world, handlers);
      expect(delivered).toEqual([]);
      const [document] = await outboundDocuments(world, ids[0] ?? '');
      const batchFile = await batchFileOf(world, document?.id ?? '');
      expect(batchFile).toMatchObject({
        status: 'error',
        error: { ...error, details: { hookKind: 'envelopeOverride', mappingId: 'ENV' } },
      });
      // The hook runs before any number is taken (REQ-ENV-003).
      expect(await counter(world, 'isa')).toBeNull();
      expect(world.hookSessions()).toEqual({ opened: 1, closed: 1 });
      // As for SERIALIZE_INVALID (Q-282 point 5): the batch stays `flushing`, its documents `ok`.
      expect((await batchOf(world, batchFile)).batch).toMatchObject({ status: 'flushing' });
      const documents = await outboundDocuments(world, ids[0] ?? '');
      expect(documents.map((d) => d.status)).toEqual(['ok']);
      // The failure is visible to operators: an `Errors` metric with the hook's code, and the batch
      // file itself in `error` (search and error views list it; the retry below recovers it).
      expect(world.metrics.filter((m) => 'Errors' in m)).toMatchObject([
        { Errors: 1, Code: error.code },
      ]);
    },
  );

  it('REQ-ENV-002 WP-714 AC3 a merged EDIFACT file without groups writes no UNG/UNE for hook UNG ids', async () => {
    const edifact = profile('p-edifact', {
      ...EDIFACT_SETTINGS,
      overrideHook: HOOK,
      overridableFields: ['UNG.S006.0040', 'UNG.S007.0044', 'UNB.S002.0004'],
    });
    const body = `return { 'UNG.S006.0040': 'HOOKSENDER', 'UNG.S007.0044': 'HOOKRECIP', 'UNB.S002.0004': 'HOOKUNB' };`;
    const world = await hookedMergeWorld(PER_RUN, () => [edifactOrder(), edifactOrder()], body, [
      edifact,
    ]);
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    await pumpAll(world, handlers);
    const [file] = await deliveredFiles(world, delivered);
    const text = file?.text ?? '';
    expect(text).toMatch(/^UNB\+UNOC:3\+HOOKUNB:ZZ\+/);
    expect(text).not.toMatch(/'UNG\+/);
    expect(text).not.toMatch(/'UNE\+/);
    expect(
      world.lines.filter((l) => l.message === 'envelope.override_ignored').map((l) => l.field),
    ).toEqual(['UNG.S006.0040', 'UNG.S007.0044']);
  });
});

describe('WP-714 hook sessions of the flush job', () => {
  it('REQ-SCR-012 WP-714 AC4 a flush that runs the hook opens one session and closes it', async () => {
    const world = await hookedMergeWorld(PER_RUN, numbered(), ORDER_HOOK);
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    // The process job runs no hook for a merging leg.
    expect(world.hookSessions()).toEqual({ opened: 0, closed: 0 });
    await pumpAll(world, handlers);
    expect(delivered).toHaveLength(1);
    expect(world.hookSessions()).toEqual({ opened: 1, closed: 1 });
  });

  it('REQ-SCR-012 WP-714 AC4 a flush job that fails after the hook ran closes its session', async () => {
    const world = await hookedMergeWorld(PER_RUN, numbered(), ORDER_HOOK);
    const { handlers, delivered } = engine(world.deps);
    const { tracking } = world.adapters;
    const allocate = tracking.allocateCounterRange.bind(tracking);
    let failures = 0;
    tracking.allocateCounterRange = async (...args) => {
      if (failures++ === 0) throw new Error('store down');
      return allocate(...args);
    };
    const { ids } = await receiveRun(world);
    expect(await processAll(world, ids)).toEqual([]);
    await waitFor(world, handlers, 600, 30);
    expect(delivered).toHaveLength(1);
    // One session for each flush job that ran the hook: the failed one and its retry.
    expect(world.hookRuns()).toBe(2);
    expect(world.hookSessions()).toEqual({ opened: 2, closed: 2 });
  });

  it('REQ-ENV-005 WP-714 AC4 a flush whose profile names no hook opens no session', async () => {
    const world = withHookRuntime(await mergeWorld(PER_RUN, numbered()));
    const { handlers, delivered } = engine(world.deps);
    const { ids } = await receiveRun(world);
    await processAll(world, ids);
    await pumpAll(world, handlers);
    expect(delivered).toHaveLength(1);
    expect(world.hookSessions()).toEqual({ opened: 0, closed: 0 });
  });
});

const BROKEN_HOOK = `throw new Error('no region');`;

/** Replaces the hook bundle with one whose body is `body`, as a fixed hook would be published. */
async function republishHook(world: World, body: string): Promise<void> {
  const { mappingBundles } = await world.adapters.configSnapshots.current(TENANT);
  const others = mappingBundles.filter((b) => b.code !== 'ENV');
  await publish(world, { mappingBundles: [...others, await overrideBundle('ENV', body)] });
}

/** A per-run batch whose flush failed on the broken hook, and its batch file. */
async function failedFlush() {
  const world = await hookedMergeWorld(PER_RUN, numbered(), BROKEN_HOOK);
  const { handlers, delivered } = engine(world.deps);
  const { ids } = await receiveRun(world);
  expect(await processAll(world, ids)).toEqual([]);
  await pumpAll(world, handlers);
  const [document] = await outboundDocuments(world, ids[0] ?? '');
  const batchFile = await batchFileOf(world, document?.id ?? '');
  expect(batchFile).toMatchObject({ status: 'error', error: { code: 'MAPPING_ERROR' } });
  return { world, handlers, delivered, ids, batchFile };
}

describe('WP-714 retry of a batch file that failed at flush', () => {
  it('Q-748 WP-714 AC2 a batch file that failed on its hook is retried to the flush and writes the file once', async () => {
    const { world, handlers, delivered, ids, batchFile } = await failedFlush();
    await republishHook(world, ORDER_HOOK);
    const runs = createRunFunctions(world.deps);
    const { run, problems } = await runs.retryArtifacts(TENANT, [batchFile.id], 'user-1');
    expect(problems).toEqual([]);
    await pumpAll(world, handlers);

    const [file, ...others] = await deliveredFiles(world, delivered);
    expect(others).toEqual([]);
    const text = file?.text ?? '';
    expect(field(text, 'ISA', 6)).toBe('PO-001         ');
    // The failed attempt took no number, so the retry writes the numbers a first success would.
    expect(field(text, 'ISA', 13)).toBe('000000001');
    expect(await counter(world, 'isa')).toBe(1n);
    const { tracking } = world.adapters;
    expect(await tracking.getArtifact(TENANT, batchFile.id)).toMatchObject({
      status: 'ok',
      stage: 'enveloped',
      runId: run.id,
    });
    expect((await batchOf(world, batchFile)).batch).toMatchObject({ status: 'flushed' });
    expect(await tracking.getRun(TENANT, run.id)).toMatchObject({ status: 'ok' });
    const documents = await outboundDocuments(world, ids[0] ?? '');
    expect(documents.map((d) => d.status)).toEqual(['ok']);
    // A second retry is refused: the file is no longer in error, and nothing is sent again.
    const again = await runs.retryArtifacts(TENANT, [batchFile.id], 'user-1');
    expect(again.problems).toMatchObject([{ code: 'ILLEGAL_TRANSITION' }]);
    await pumpAll(world, handlers);
    expect(delivered).toHaveLength(1);
    expect(world.hookSessions()).toEqual({ opened: 2, closed: 2 });
  });

  it('Q-748 WP-714 AC2 a retry while the hook is still broken fails again and can be retried later', async () => {
    const { world, handlers, delivered, ids, batchFile } = await failedFlush();
    const runs = createRunFunctions(world.deps);
    const { run, problems } = await runs.retryArtifacts(TENANT, [batchFile.id], 'user-1');
    expect(problems).toEqual([]);
    await pumpAll(world, handlers);

    expect(delivered).toEqual([]);
    const { tracking } = world.adapters;
    expect(await tracking.getArtifact(TENANT, batchFile.id)).toMatchObject({
      status: 'error',
      stage: 'translated',
      error: { code: 'MAPPING_ERROR', details: { hookKind: 'envelopeOverride' } },
    });
    expect(await tracking.getRun(TENANT, run.id)).toMatchObject({ status: 'error' });
    expect((await batchOf(world, batchFile)).batch).toMatchObject({ status: 'flushing' });
    const documents = await outboundDocuments(world, ids[0] ?? '');
    expect(documents.map((d) => d.status)).toEqual(['ok']);
    expect(await counter(world, 'isa')).toBeNull();
    expect(world.hookSessions()).toEqual({ opened: 2, closed: 2 });

    // Once the hook is fixed, the same file can still be retried.
    await republishHook(world, ORDER_HOOK);
    expect((await runs.retryArtifacts(TENANT, [batchFile.id], 'user-1')).problems).toEqual([]);
    await pumpAll(world, handlers);
    expect(delivered).toHaveLength(1);
    expect(await counter(world, 'isa')).toBe(1n);
  });
});
