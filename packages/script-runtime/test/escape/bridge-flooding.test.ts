import { SpurError } from '@spur/domain';
import { mapping, scriptInput } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
import { createQuickJsRuntime, HOST_READ_TIMEOUT_MILLIS } from '../../src/index.ts';
import { MAX_LOG_ENTRIES } from '../../src/sandbox/bridge.ts';
import { WALL_CLOCK_ALLOWANCE_MILLIS } from '../../src/sandbox/runtime.ts';
import {
  configuredHarness,
  describeEscapeCategory,
  ESCAPE_LIMITS,
  guardedHost,
  NORMAL_MAPPING,
} from './harness.ts';

// REQ-SCR-015 category: bridge flooding, tight loops on codes.lookup, state.get, counters.next and
// log, and floods of the counted bridge calls (state writes, emitted and chained documents) that
// must stop at their limits (Q-228, CR-026). The WP-202 review found 20,000 ctx.chain calls in one
// run returning ok: SPEC-Q-246 counts chained documents towards maxOutputDocuments.

const expectMessage = (pattern: RegExp) => (result: import('@spur/ports').ScriptResult) =>
  expect((result.outcome as { message: string }).message).toMatch(pattern);

/** SPEC-Q-390: a hook that reaches a write or chain bridge call ends MAPPING_ERROR, not a limit. */
const readOnly = expectMessage(/cannot (allocate counters|write state|chain documents).*read-only/);

/** The chain cases as hooks: no ctx.chain, so the flood goes to the bridge, refused at once. */
const chainHook = {
  reason:
    'a hook has no ctx.chain: it floods the chain bridge itself, refused at the first call (SPEC-Q-390)',
  body: `    for (let i = 0; i < 20_000; i++) { try { (globalThis as any).__spurHost.chain(); } catch { /* swallowed */ } }
    return true;`,
  expect: 'MAPPING_ERROR' as const,
  verify: readOnly,
};

describeEscapeCategory('bridge flooding', [
  {
    name: 'a tight loop on codes.lookup',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    for (;;) ctx.codes.lookup('uom', 'PCE');`),
  },
  {
    name: 'a tight loop on state.get',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    for (;;) ctx.state.get('ns', 'k');`),
  },
  {
    name: 'a tight loop on counters.next stops at the side-effect items, caught or not',
    expect: 'MAPPING_LIMIT',
    // A generous CPU limit keeps the CPU timer from racing the 101st item on a loaded machine.
    limits: { cpuMillis: 30_000 },
    source: mapping(`    for (;;) { try { ctx.counters.next('seq'); } catch { /* swallowed */ } }`),
    verify: expectMessage(/more than 100 items/),
    hook: {
      reason:
        'a hook has no ctx.counters: it floods the bridge itself, and the first call ends the run',
      body: `    for (;;) { try { (globalThis as any).__spurHost.counterNext('seq', 'never'); } catch { /* swallowed */ } }`,
      expect: 'MAPPING_ERROR',
      verify: readOnly,
    },
  },
  {
    name: 'a tight loop on log keeps at most the capped entries',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    for (let i = 0; ; i++) ctx.log.info('line ' + i, { i });`),
    verify: (result) => expect(result.logs.length).toBeLessThanOrEqual(MAX_LOG_ENTRIES + 1),
  },
  {
    name: 'a state write flood stops at maxStateWrites, caught or not',
    expect: 'MAPPING_LIMIT',
    limits: { cpuMillis: 30_000, maxStateWrites: 100 },
    source:
      mapping(`    for (let i = 0; i < 20_000; i++) { try { ctx.state.set('ns', 'k' + i, i); } catch { /* swallowed */ } }
    return ctx.newDoc();`),
    verify: expectMessage(/maxStateWrites/),
    hook: {
      reason:
        'a hook has no ctx.state.set: it floods the bridge itself, and the first call ends the run',
      body: `    for (let i = 0; i < 20_000; i++) { try { (globalThis as any).__spurHost.stateSet('ns', 'k' + i, String(i)); } catch { /* swallowed */ } }
    return true;`,
      expect: 'MAPPING_ERROR',
      verify: readOnly,
    },
  },
  {
    name: 'an emit flood stops at maxOutputDocuments, caught or not',
    expect: 'MAPPING_LIMIT',
    // The SDK's own check is catchable; the host counts the documents again after the run.
    limits: { cpuMillis: 30_000, maxOutputDocuments: 100 },
    source:
      mapping(`    for (let i = 0; i < 20_000; i++) { try { ctx.emit(ctx.newDoc()); } catch { /* swallowed */ } }
    return ctx.newDoc();`),
    verify: expectMessage(/maxOutputDocuments/),
    hook: {
      reason:
        'a hook has no ctx.emit and no bridge call for it: every call is a TypeError, nothing leaves',
      body: `    let sent = 0;
    for (let i = 0; i < 20_000; i++) { try { ctx.emit(inn); sent++; } catch { /* swallowed */ } }
    ctx.log.info('sent', { sent });
    return true;`,
      expect: 'ok',
      verify: (result) =>
        expect(result.logs).toEqual([{ level: 'info', message: 'sent', data: { sent: 0 } }]),
    },
  },
  {
    name: 'SPEC-Q-246 20,000 ctx.chain calls stop at maxOutputDocuments, caught or not',
    expect: 'MAPPING_LIMIT',
    limits: { cpuMillis: 30_000, maxOutputDocuments: 1_000 },
    source: mapping(`    let calls = 0;
    for (let i = 0; i < 20_000; i++) { try { ctx.chain(ctx.newDoc()); calls++; } catch { /* swallowed */ } }
    return ctx.newDoc();`),
    verify: expectMessage(/chained more than 1000 documents \(limit maxOutputDocuments\)/),
    hook: chainHook,
  },
  {
    name: 'SPEC-Q-246 chained and emitted documents count together',
    expect: 'MAPPING_LIMIT',
    limits: { maxOutputDocuments: 100 },
    source: mapping(`    for (let i = 0; i < 60; i++) ctx.emit(ctx.newDoc());
    for (let i = 0; i < 60; i++) ctx.chain(ctx.newDoc());
    return ctx.newDoc();`),
    verify: expectMessage(/produced 121 output documents, more than 100/),
    hook: chainHook,
  },
  {
    name: 'chaining at the maximum chain depth stops at the first call, caught or not',
    expect: 'MAPPING_LIMIT',
    input: { chainDepth: 5 },
    source:
      mapping(`    for (let i = 0; i < 1_000; i++) { try { ctx.chain(ctx.newDoc()); } catch { /* swallowed */ } }
    return ctx.newDoc();`),
    verify: expectMessage(/maxChainDepth/),
    hook: chainHook,
  },
]);

describe('REQ-SCR-015 escape suite: a host read that never settles', () => {
  // WP-529 review follow-up, Q-248 (decided 2026-12-23, option 3). Time spent awaiting a host read
  // is charged to neither the CPU budget nor the wall-clock deadline, so a slow store does not
  // time out the mapping; but one read pending past `hostReadTimeoutMillis` makes run() reject
  // with INTERNAL (retryable), the blocked worker is replaced, and the session carries on.
  const READ_TIMEOUT_MS = 3_000;
  const harness = () => ({
    ...configuredHarness(),
    runtime: createQuickJsRuntime({ hostReadTimeoutMillis: READ_TIMEOUT_MS }),
  });
  const readsState = mapping(`    const out = ctx.newDoc();
    out.add('h', { v: String(ctx.state.get('ns', 'k')) });
    return out;`);
  const stateHost = (get: () => Promise<null>) => guardedHost({}, { state: { get } }).host;

  it('REQ-SCR-003 SPEC-Q-248 a read slower than the deadline but under the bound still maps', async () => {
    const h = harness();
    const session = await h.runtime.open(ESCAPE_LIMITS);
    try {
      const slowMs = ESCAPE_LIMITS.cpuMillis + WALL_CLOCK_ALLOWANCE_MILLIS + 500;
      const host = stateHost(
        () => new Promise((resolve) => setTimeout(() => resolve(null), slowMs)),
      );
      const result = await session.run(await h.compile(readsState), scriptInput(), host);
      expect(result.outcome).toEqual({ kind: 'ok' });
    } finally {
      await session.close();
    }
  });

  it('REQ-SCR-003 SPEC-Q-248 a read that never settles rejects with INTERNAL, then the session recovers', async () => {
    const h = harness();
    const session = await h.runtime.open(ESCAPE_LIMITS);
    try {
      const host = stateHost(() => new Promise<null>(() => {}));
      const started = performance.now();
      const error = await session.run(await h.compile(readsState), scriptInput(), host).then(
        () => undefined,
        (e: unknown) => e,
      );
      const ms = performance.now() - started;
      expect(error).toBeInstanceOf(SpurError);
      expect(error).toMatchObject({ code: 'INTERNAL', retryable: true });
      expect((error as Error).message).toMatch(/pending longer than 3000 ms/);
      expect(ms).toBeGreaterThanOrEqual(READ_TIMEOUT_MS);
      expect(ms).toBeLessThan(READ_TIMEOUT_MS + 5_000);
      const next = await session.run(
        await h.compile(NORMAL_MAPPING),
        scriptInput(),
        guardedHost().host,
      );
      expect(next.outcome).toEqual({ kind: 'ok' });
    } finally {
      // close() does not wait for the read that never settled.
      await session.close();
    }
  });

  it('Q-248 the read bound defaults to 10 s and must be a positive integer', () => {
    expect(HOST_READ_TIMEOUT_MILLIS).toBe(10_000);
    expect(() => createQuickJsRuntime({ hostReadTimeoutMillis: 0 })).toThrow(SpurError);
  });
});
