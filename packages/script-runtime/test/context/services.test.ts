import { SpurError } from '@spur/domain';
import type { ScriptResult, TrackingStore } from '@spur/ports';
import { DEFAULT_SCRIPT_LIMITS, mapping, scriptInput } from '@spur/ports/contract';
import { afterAll, describe, expect, it } from 'vitest';
import { createScriptHost } from '../../src/host.ts';
import { createQuickJsRuntime } from '../../src/index.ts';
import { compileBundle } from '../sandbox-helpers.ts';
import {
  ARTIFACT,
  closeSession,
  contextEnv,
  firstFields,
  RUN_AT,
  runBody,
  runHookBody,
  TENANT,
  UOM,
} from './helpers.ts';

// WP-204 context services in the sandbox with the real prelude, over createScriptHost, the memory
// TrackingStore of adapters-local and a hand-built config snapshot.

afterAll(closeSession);

const ARTIFACT_B = '0190a000-0000-7000-8000-0000000004b2';
const ARTIFACT_C = '0190a000-0000-7000-8000-0000000004b3';
const ARTIFACT_D = '0190a000-0000-7000-8000-0000000004b4';

/** A `map` body that writes `fields` (an object expression) to one record and returns the doc. */
const writes = (fields: string, before = '') =>
  `${before}    const out = ctx.newDoc();
    out.add('r', ${fields});
    return out;`;

const TWO_INVOICES = writes(`{ a: ctx.counters.next('inv'), b: ctx.counters.next('inv') }`);

function expectError(result: ScriptResult, code: string, message?: RegExp) {
  expect(result.outcome).toMatchObject({ kind: 'error', code });
  if (message) expect((result.outcome as { message: string }).message).toMatch(message);
  expect(result.sideEffects).toEqual({ counters: [], state: [] });
}

async function expectConflict(commit: Promise<void>) {
  const error = await commit.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(SpurError);
  expect((error as SpurError).code).toBe('CONFLICT');
}

describe('WP-204 context services', () => {
  it('REQ-CL-003 AC1 codes.lookup, reverse and require read the snapshot by default and named column', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      writes(`{
      lookup: ctx.codes.lookup('uom', 'PCE'),
      named: ctx.codes.lookup('uom', 'PCE', 'name'),
      reverse: ctx.codes.reverse('uom', 'KG'),
      reverseNamed: ctx.codes.reverse('uom', 'Kilogram', 'name'),
      required: ctx.codes.require('uom', 'KGM', 'name'),
      miss: String(ctx.codes.lookup('uom', 'XXX')),
      noValue: String(ctx.codes.lookup('uom', 'EA')),
      reverseMiss: String(ctx.codes.reverse('uom', 'XXX')),
      noList: String(ctx.codes.lookup('colours', 'PCE')),
      noColumn: String(ctx.codes.lookup('uom', 'PCE', 'colour')),
    }`),
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(firstFields(result)).toEqual({
      lookup: 'EA',
      named: 'Piece',
      reverse: 'KGM',
      reverseNamed: 'KGM',
      required: 'Kilogram',
      miss: 'null',
      noValue: 'null',
      reverseMiss: 'null',
      noList: 'null',
      noColumn: 'null',
    });
  });

  it('REQ-CL-003 AC1 codes.require on a miss is MAPPING_ERROR naming list and key', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      `    ctx.codes.require('uom', 'XXX');\n    return ctx.newDoc();`,
      host(),
    );
    expectError(result, 'MAPPING_ERROR', /code list uom has no entry for key "XXX"/i);
    const named = await runBody(
      `    ctx.codes.require('uom', 'EA', 'x12');\n    return ctx.newDoc();`,
      host(),
    );
    expectError(named, 'MAPPING_ERROR', /uom.*"EA".*column x12/);
  });

  it('REQ-SCR-006 AC2 a failed mapping returns no side effects and the store is unchanged', async () => {
    const { host, tracking } = contextEnv();
    await tracking.resetCounter(TENANT, 'inv', 5n);
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-1', value: { n: 1 } }, null);
    const result = await runBody(
      `    ctx.counters.next('inv');
    ctx.counters.next('inv');
    ctx.state.set('orders', 'PO-1', { n: 2 });
    ctx.state.set('orders', 'PO-2', { n: 1 });
    return ctx.fail('REJECTED', 'not for us');`,
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'fail', tenantCode: 'REJECTED', message: 'not for us' });
    expect(result.sideEffects).toEqual({ counters: [], state: [] });
    await tracking.commitSideEffects(TENANT, ARTIFACT, result.sideEffects);
    expect(await tracking.getCounter(TENANT, 'inv')).toBe(5n);
    expect(await tracking.listCounterAllocations(TENANT, ARTIFACT)).toEqual([]);
    expect(await tracking.getState(TENANT, 'orders', 'PO-1')).toMatchObject({
      value: { n: 1 },
      version: 1,
    });
    expect(await tracking.getState(TENANT, 'orders', 'PO-2')).toBeNull();
  });

  it('REQ-SCR-007 AC3 a retried artifact gets the same counter values and the counter does not move', async () => {
    const { host, tracking } = contextEnv();
    await tracking.resetCounter(TENANT, 'inv', 5n);
    const first = await runBody(TWO_INVOICES, host());
    expect(firstFields(first)).toEqual({ a: '6', b: '7' });
    expect(first.sideEffects.counters).toEqual([
      { key: 'inv', callIndex: 0, value: 6n },
      { key: 'inv', callIndex: 1, value: 7n },
    ]);
    await tracking.commitSideEffects(TENANT, ARTIFACT, first.sideEffects);
    expect(await tracking.getCounter(TENANT, 'inv')).toBe(7n);

    const retry = await runBody(TWO_INVOICES, host());
    expect(firstFields(retry)).toEqual({ a: '6', b: '7' });
    expect(retry.sideEffects).toEqual(first.sideEffects);
    await tracking.commitSideEffects(TENANT, ARTIFACT, retry.sideEffects);
    expect(await tracking.getCounter(TENANT, 'inv')).toBe(7n);
  });

  it('REQ-SCR-007 REQ-CNT-001 AC4 artifacts get distinct increasing values; a moved counter is CONFLICT', async () => {
    const { host, tracking } = contextEnv();
    const a = await runBody(TWO_INVOICES, host(ARTIFACT));
    await tracking.commitSideEffects(TENANT, ARTIFACT, a.sideEffects);
    const b = await runBody(TWO_INVOICES, host(ARTIFACT_B), { artifactId: ARTIFACT_B });
    await tracking.commitSideEffects(TENANT, ARTIFACT_B, b.sideEffects);
    expect([firstFields(a), firstFields(b)]).toEqual([
      { a: '1', b: '2' },
      { a: '3', b: '4' },
    ]);

    // C reads the counter at 4; D commits 5 and 6 before C commits.
    const c = await runBody(TWO_INVOICES, host(ARTIFACT_C), { artifactId: ARTIFACT_C });
    const d = await runBody(TWO_INVOICES, host(ARTIFACT_D), { artifactId: ARTIFACT_D });
    expect(firstFields(c)).toEqual({ a: '5', b: '6' });
    await tracking.commitSideEffects(TENANT, ARTIFACT_D, d.sideEffects);
    await expectConflict(tracking.commitSideEffects(TENANT, ARTIFACT_C, c.sideEffects));
    expect(await tracking.getCounter(TENANT, 'inv')).toBe(6n);
    expect(await tracking.listCounterAllocations(TENANT, ARTIFACT_C)).toEqual([]);
  });

  it('REQ-CNT-001 AC5 daily and yearly resets suffix the key with the run date; pad left-pads', async () => {
    const env = contextEnv();
    const body = writes(`{
      daily: ctx.counters.next('asn', { reset: 'daily', pad: 6 }),
      yearly: ctx.counters.next('asn', { reset: 'yearly' }),
      never: ctx.counters.next('asn', { reset: 'never', pad: 2 }),
    }`);
    const day1 = await runBody(body, env.host(ARTIFACT));
    expect(firstFields(day1)).toEqual({ daily: '000001', yearly: '1', never: '01' });
    expect(day1.sideEffects.counters.map((c) => c.key)).toEqual([
      'asn@20261222',
      'asn@2026',
      'asn',
    ]);
    await env.tracking.commitSideEffects(TENANT, ARTIFACT, day1.sideEffects);

    env.clock.set('2026-12-23T00:00:01.000Z');
    const day2 = await runBody(body, env.host(ARTIFACT_B), { artifactId: ARTIFACT_B });
    expect(firstFields(day2)).toEqual({ daily: '000001', yearly: '2', never: '02' });
    expect(day2.sideEffects.counters[0]?.key).toBe('asn@20261223');
    await env.tracking.commitSideEffects(TENANT, ARTIFACT_B, day2.sideEffects);

    env.clock.set('2027-01-01T00:00:00.000Z');
    const year2 = await runBody(body, env.host(ARTIFACT_C), { artifactId: ARTIFACT_C });
    expect(firstFields(year2)).toEqual({ daily: '000001', yearly: '1', never: '03' });
  });

  it('REQ-CNT-001 AC5 counter keys and options outside the contract are MAPPING_ERROR', async () => {
    const { host } = contextEnv();
    for (const call of [
      `ctx.counters.next('a#b')`,
      `ctx.counters.next('a@b')`,
      `ctx.counters.next('')`,
      `ctx.counters.next('inv', { pad: -1 })`,
      `ctx.counters.next('inv', { pad: 1.5 })`,
      `ctx.counters.next('inv', { reset: 'monthly' as never })`,
      `ctx.counters.next('inv', 3 as never)`,
    ]) {
      const result = await runBody(`    ${call};\n    return ctx.newDoc();`, host());
      expectError(result, 'MAPPING_ERROR', /ctx\.counters\.next/);
    }
  });

  it('REQ-ST-001 REQ-SCR-006 AC6 state reads see buffered writes; writes carry expectVersion; a changed entry is CONFLICT', async () => {
    const { host, tracking } = contextEnv();
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-1', value: { n: 1 } }, null);
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-0', value: 'old' }, null);
    const body = writes(
      `{ before, after: JSON.stringify(after), gone: String(gone), never: String(never) }`,
      `    const before = JSON.stringify(ctx.state.get('orders', 'PO-1'));
    ctx.state.set('orders', 'PO-1', { n: 2 }, { ttlSeconds: 60 });
    const after = ctx.state.get('orders', 'PO-1');
    ctx.state.delete('orders', 'PO-0');
    const gone = ctx.state.get('orders', 'PO-0');
    const never = ctx.state.get('orders', 'PO-9');
`,
    );
    const result = await runBody(body, host());
    expect(firstFields(result)).toEqual({
      before: '{"n":1}',
      after: '{"n":2}',
      gone: 'null',
      never: 'null',
    });
    expect(result.sideEffects.state).toEqual([
      {
        op: 'set',
        namespace: 'orders',
        key: 'PO-1',
        value: { n: 2 },
        ttlSeconds: 60,
        expectVersion: 1,
      },
      { op: 'delete', namespace: 'orders', key: 'PO-0', expectVersion: 1 },
    ]);

    // Another writer changes PO-1 before the commit.
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-1', value: { n: 9 } }, 1);
    await expectConflict(tracking.commitSideEffects(TENANT, ARTIFACT, result.sideEffects));
    expect(await tracking.getState(TENANT, 'orders', 'PO-0')).toMatchObject({ value: 'old' });

    // The retried document reads version 2 and commits.
    const retry = await runBody(body, host());
    expect(retry.sideEffects.state[0]).toMatchObject({ expectVersion: 2 });
    await tracking.commitSideEffects(TENANT, ARTIFACT, retry.sideEffects);
    expect(await tracking.getState(TENANT, 'orders', 'PO-1')).toMatchObject({
      value: { n: 2 },
      version: 3,
    });
    expect(await tracking.getState(TENANT, 'orders', 'PO-0')).toBeNull();
  });

  it('REQ-ST-001 AC6 a new entry is written with expectVersion null', async () => {
    const { host, tracking } = contextEnv();
    const result = await runBody(
      `    ctx.state.set('asn', 'last', 41);\n    return ctx.newDoc();`,
      host(),
    );
    expect(result.sideEffects.state).toEqual([
      { op: 'set', namespace: 'asn', key: 'last', value: 41, expectVersion: null },
    ]);
    await tracking.commitSideEffects(TENANT, ARTIFACT, result.sideEffects);
    expect(await tracking.getState(TENANT, 'asn', 'last')).toMatchObject({ value: 41, version: 1 });
  });

  it('REQ-ST-001 REQ-SCR-006 AC6 writes to one key collapse to the last and commit', async () => {
    const { host, tracking } = contextEnv();
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-1', value: 1 }, null);
    const result = await runBody(
      `    ctx.state.set('orders', 'PO-1', 2);
    ctx.state.set('orders', 'PO-2', 'a');
    ctx.state.set('orders', 'PO-1', 3, { ttlSeconds: 60 });
    ctx.state.set('orders', 'PO-2', 'b');
    ctx.state.set('orders', 'PO-3', 'new');
    ctx.state.delete('orders', 'PO-3');
    ctx.state.delete('orders', 'PO-4');
    return ctx.newDoc();`,
      host(),
    );
    expect(result.sideEffects.state).toEqual([
      { op: 'set', namespace: 'orders', key: 'PO-1', value: 3, ttlSeconds: 60, expectVersion: 1 },
      { op: 'set', namespace: 'orders', key: 'PO-2', value: 'b', expectVersion: null },
      { op: 'delete', namespace: 'orders', key: 'PO-3', expectVersion: null },
      { op: 'delete', namespace: 'orders', key: 'PO-4', expectVersion: null },
    ]);
    await tracking.commitSideEffects(TENANT, ARTIFACT, result.sideEffects);
    expect(await tracking.getState(TENANT, 'orders', 'PO-1')).toMatchObject({
      value: 3,
      version: 2,
    });
    expect(await tracking.getState(TENANT, 'orders', 'PO-2')).toMatchObject({
      value: 'b',
      version: 1,
    });
    expect(await tracking.getState(TENANT, 'orders', 'PO-3')).toBeNull();
    expect(await tracking.getState(TENANT, 'orders', 'PO-4')).toBeNull();
  });

  it('REQ-ST-001 REQ-SCR-006 AC6 set then delete of a stored key commits as one delete', async () => {
    const { host, tracking } = contextEnv();
    await tracking.putState(TENANT, { namespace: 'orders', key: 'PO-1', value: 1 }, null);
    const result = await runBody(
      `    ctx.state.set('orders', 'PO-1', 2);\n    ctx.state.delete('orders', 'PO-1');\n    return ctx.newDoc();`,
      host(),
    );
    expect(result.sideEffects.state).toEqual([
      { op: 'delete', namespace: 'orders', key: 'PO-1', expectVersion: 1 },
    ]);
    await tracking.commitSideEffects(TENANT, ARTIFACT, result.sideEffects);
    expect(await tracking.getState(TENANT, 'orders', 'PO-1')).toBeNull();
  });

  it('REQ-SCR-003 maxStateWrites counts every write call, also those to the same key', async () => {
    const { host } = contextEnv();
    const session = await createQuickJsRuntime().open({
      ...DEFAULT_SCRIPT_LIMITS,
      maxStateWrites: 3,
    });
    try {
      const run = async (n: number) =>
        session.run(
          await compileBundle(
            mapping(
              `    for (let i = 0; i < ${n}; i++) ctx.state.set('n', 'k', i);\n    return ctx.newDoc();`,
            ),
          ),
          scriptInput({ artifactId: ARTIFACT }),
          host(),
        );
      const atLimit = await run(3);
      expect(atLimit.outcome).toEqual({ kind: 'ok' });
      expect(atLimit.sideEffects.state).toHaveLength(1);
      expect((await run(4)).outcome).toMatchObject({ kind: 'error', code: 'MAPPING_LIMIT' });
    } finally {
      await session.close();
    }
  });

  it('REQ-SCR-004 Q-240 names with # or @, or over 512 bytes, are MAPPING_ERROR, never INTERNAL', async () => {
    const { host } = contextEnv();
    const raw = '(globalThis as any).__spurHost';
    for (const call of [
      `ctx.state.get('a#b', 'k')`,
      `ctx.state.get('n', 'k#1')`,
      `ctx.state.set('a#b', 'k', 1)`,
      `ctx.state.delete('n', 'k#x')`,
      `ctx.counters.next('a#b')`,
      `ctx.state.get('n', '€'.repeat(171))`,
      `${raw}.stateGet('a#b', 'k')`,
      `${raw}.stateGet('n', 'k@1')`,
      `${raw}.stateSet('n', 'k#2', '1')`,
      `${raw}.stateDelete('n#', 'k')`,
      `${raw}.stateGet('n', '€'.repeat(171))`,
      `${raw}.counterNext('a#b')`,
      `${raw}.counterNext('inv@20261222')`,
      `${raw}.counterNext('é'.repeat(257))`,
      `${raw}.counterNext('inv', 'monthly')`,
    ]) {
      const result = await runBody(`    ${call};\n    return ctx.newDoc();`, host());
      expectError(result, 'MAPPING_ERROR');
      const caught = await runBody(
        `    try { ${call}; } catch { /* ignored */ }\n    return ctx.newDoc();`,
        host(),
      );
      expect(caught.outcome, call).toEqual({ kind: 'ok' });
    }
  });

  it('REQ-CNT-001 Q-240 the bridge adds the reset suffix from the run clock', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      writes(
        `{ d: (globalThis as any).__spurHost.counterNext('inv', 'daily'), y: (globalThis as any).__spurHost.counterNext('inv', 'yearly') }`,
      ),
      host(),
    );
    expect(firstFields(result)).toEqual({ d: '1', y: '1' });
    expect(result.sideEffects.counters.map((c) => c.key)).toEqual(['inv@20261222', 'inv@2026']);
  });

  it('REQ-ST-001 AC7 a state value over 64 KB serialized is MAPPING_ERROR', async () => {
    const { host } = contextEnv();
    // A JSON string serializes with its two quotes: 65,534 characters are 65,536 bytes.
    const fits = await runBody(
      `    ctx.state.set('n', 'k', 'x'.repeat(65_534));\n    return ctx.newDoc();`,
      host(),
    );
    expect(fits.outcome).toEqual({ kind: 'ok' });
    for (const value of [
      `'x'.repeat(65_535)`,
      `'é'.repeat(40_000)`,
      `{ big: 'y'.repeat(70_000) }`,
    ]) {
      const result = await runBody(
        `    ctx.state.set('n', 'k', ${value});\n    return ctx.newDoc();`,
        host(),
      );
      expectError(result, 'MAPPING_ERROR', /65536 bytes/);
    }
    const notJson = await runBody(
      `    ctx.state.set('n', 'k', undefined);\n    return ctx.newDoc();`,
      host(),
    );
    expectError(notJson, 'MAPPING_ERROR', /JSON value/);
  });

  it('REQ-SCR-004 REQ-SCR-009 AC8 ctx.now() and new Date() equal the Clock instant; runs are byte-identical', async () => {
    const env = contextEnv();
    await env.tracking.resetCounter(TENANT, 'inv', 41n);
    const body = writes(`{
      now: ctx.now(),
      date: new Date().toISOString(),
      dateNow: String(Date.now()),
      local: String(new Date().getHours()),
      inv: ctx.counters.next('inv', { pad: 4 }),
      uom: ctx.codes.lookup('uom', 'PCE'),
      random: String(Math.random()),
    }`);
    const first = await runBody(body, env.host());
    expect(firstFields(first)).toMatchObject({
      now: RUN_AT,
      date: RUN_AT,
      dateNow: String(Date.parse(RUN_AT)),
      local: '10',
      inv: '0042',
    });
    const second = await runBody(body, env.host());
    const bytes = (r: ScriptResult) =>
      JSON.stringify(r, (_k, v: unknown) => (typeof v === 'bigint' ? `${v}n` : v));
    expect(bytes(second)).toBe(bytes(first));
  });

  it('REQ-CON-008 AC9 log entries reach ScriptResult.logs and the logger, without input values', async () => {
    const { host, logger } = contextEnv();
    const result = await runBody(
      `    const po = inn.require('BGM', '1004');
    ctx.log.info('order ' + po, { po, lines: 2 });
    ctx.log.warn('check ' + po);
    return ctx.newDoc();`,
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.logs).toEqual([
      { level: 'info', message: 'order PO-1', data: { po: 'PO-1', lines: 2 } },
      { level: 'warn', message: 'check PO-1' },
    ]);
    expect(logger.lines.map((l) => l.level)).toEqual(['info', 'warn']);
    for (const line of logger.lines) {
      expect(line.data).toMatchObject({ tenantId: TENANT, artifactId: ARTIFACT });
    }
    expect(JSON.stringify(logger.lines)).not.toContain('PO-1');
  });

  it('REQ-CON-008 AC9 log arguments outside the contract are MAPPING_ERROR', async () => {
    const { host } = contextEnv();
    for (const call of [
      `ctx.log.info(42 as never)`,
      `ctx.log.warn('m', [1] as never)`,
      `ctx.log.info('m', { n: 1n } as never)`,
    ]) {
      const result = await runBody(`    ${call};\n    return ctx.newDoc();`, host());
      expectError(result, 'MAPPING_ERROR', /ctx\.log/);
    }
  });

  it('REQ-SCR-012 AC11 a hook reads codes, state and now but cannot allocate counters or write state', async () => {
    const { host, tracking } = contextEnv();
    await tracking.putState(TENANT, { namespace: 'n', key: 'k', value: 'v' }, null);
    const reads = await runHookBody(
      `    return { ISA06: String(ctx.codes.lookup('uom', 'PCE')), ISA07: String(ctx.state.get('n', 'k')), GS02: ctx.now() };`,
      host(),
    );
    expect(reads.outcome).toEqual({ kind: 'ok' });
    expect(reads.hookValue).toEqual({ ISA06: 'EA', ISA07: 'v', GS02: RUN_AT });
    for (const call of [
      `__spurHost.counterNext('inv', 'never')`,
      `__spurHost.stateSet('n', 'k', '1')`,
      `__spurHost.stateDelete('n', 'k')`,
    ]) {
      // HookContext has no counters or state writes (CR-030); the bridge refuses them too.
      // Caught or not, the write ends the run.
      const result = await runHookBody(
        `    try { (globalThis as any).${call}; } catch { /* ignored */ }\n    return {};`,
        host(),
      );
      expectError(result, 'MAPPING_ERROR', /hook.*REQ-SCR-012/);
    }
  });

  it('REQ-SCR-006 AC13 the host exposes no tracking write and never calls one', async () => {
    const { tracking, host } = contextEnv();
    await tracking.resetCounter(TENANT, 'inv', 1n);
    await tracking.putState(TENANT, { namespace: 'n', key: 'k', value: 'v' }, null);
    const reads = new Set(['getCounter', 'listCounterAllocations', 'getState']);
    const called: string[] = [];
    const readOnly = new Proxy(tracking, {
      get(target, prop, receiver) {
        const value = Reflect.get(target, prop, receiver) as unknown;
        if (typeof value !== 'function') return value;
        if (!reads.has(String(prop))) {
          return () => {
            throw new Error(`tracking write ${String(prop)} called`);
          };
        }
        return (...args: unknown[]) => {
          called.push(String(prop));
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as TrackingStore;
    const h = host(ARTIFACT, readOnly);
    expect(Object.keys(h).sort()).toEqual(['codes', 'counters', 'log', 'now', 'state']);
    expect(Object.keys(h.codes).sort()).toEqual(['lookup', 'reverse']);
    expect(Object.keys(h.counters).sort()).toEqual(['allocation', 'read']);
    expect(Object.keys(h.state)).toEqual(['get']);

    const result = await runBody(
      writes(
        `{ inv: ctx.counters.next('inv'), again: ctx.counters.next('inv'), uom: ctx.codes.lookup('uom', 'KGM') }`,
        `    ctx.state.set('n', 'k', 'w');
    ctx.state.delete('n', 'gone');
    ctx.log.info('done');
`,
      ),
      h,
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(firstFields(result)).toEqual({ inv: '2', again: '3', uom: 'KG' });
    expect(result.sideEffects.state).toHaveLength(2);
    expect(new Set(called)).toEqual(reads);
    // Allocations are listed once for the artifact, however many counter calls it makes.
    expect(called.filter((c) => c === 'listCounterAllocations')).toHaveLength(1);
    expect(await tracking.getCounter(TENANT, 'inv')).toBe(1n);
    expect(await tracking.getState(TENANT, 'n', 'k')).toMatchObject({ value: 'v' });
  });
});

describe('WP-204 createScriptHost', () => {
  const { tracking, clock, logger } = contextEnv();
  const options = {
    tenantId: TENANT,
    artifactId: ARTIFACT,
    config: { codeLists: [UOM] },
    tracking,
    clock,
    logger,
  };

  it('REQ-CON-003 invalid options are CONFIG_INVALID naming the field', () => {
    for (const [bad, field] of [
      [{ ...options, tenantId: '' }, 'tenantId'],
      [{ ...options, config: { codeLists: [{ code: 1 }] } }, 'config.codeLists.0'],
      [{ ...options, tracking: {} }, 'tracking.getCounter'],
      [{ ...options, clock: null }, 'clock'],
      [{ ...options, logger: { info() {} } }, 'logger.warn'],
    ] as const) {
      let error: unknown;
      try {
        createScriptHost(bad as never);
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(SpurError);
      expect((error as SpurError).code).toBe('CONFIG_INVALID');
      expect((error as SpurError).message).toContain(field);
    }
    expect(() =>
      createScriptHost({ ...options, clock: { now: () => new Date(Number.NaN) } }),
    ).toThrow(/valid Date/);
  });

  it('REQ-CON-006 now() is the Clock instant read once for the run', () => {
    const host = createScriptHost(options);
    clock.advance(60_000);
    expect(host.now()).toBe(RUN_AT);
  });

  it('REQ-CL-003 the first list with a code wins and reverse gives the first key in snapshot order', () => {
    const host = createScriptHost({
      ...options,
      config: {
        codeLists: [
          { ...UOM, entries: { A: { x12: 'same' }, B: { x12: 'same' } } },
          { ...UOM, entries: { A: { x12: 'other' } } },
        ],
      },
    });
    expect(host.codes.lookup('uom', 'A')).toBe('same');
    expect(host.codes.reverse('uom', 'same')).toBe('A');
    expect(host.codes.reverse('uom', 'same', 'nope')).toBeNull();
    expect(host.codes.lookup('uom', 'toString')).toBeNull();
    expect(host.codes.lookup('uom', 'A', 'toString')).toBeNull();
  });

  it('REQ-SCR-007 a failed allocation read is retried on the next call', async () => {
    let calls = 0;
    const flaky = {
      ...tracking,
      getCounter: tracking.getCounter.bind(tracking),
      getState: tracking.getState.bind(tracking),
      listCounterAllocations: async () => {
        calls += 1;
        if (calls === 1) throw new Error('outage');
        return [{ artifactId: ARTIFACT, key: 'inv', callIndex: 0, value: 9n }];
      },
    };
    const host = createScriptHost({ ...options, tracking: flaky });
    await expect(host.counters.allocation(ARTIFACT, 'inv', 0)).rejects.toThrow('outage');
    expect(await host.counters.allocation(ARTIFACT, 'inv', 0)).toBe(9n);
    expect(await host.counters.allocation(ARTIFACT, 'inv', 1)).toBeNull();
    expect(calls).toBe(2);
  });
});
