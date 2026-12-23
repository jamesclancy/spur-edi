import { mapping, scriptInput } from '@spur/ports/contract';
import { describe, expect, it } from 'vitest';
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
    name: 'a tight loop on counters.next',
    expect: 'MAPPING_TIMEOUT',
    source: mapping(`    for (;;) ctx.counters.next('seq');`),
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
  },
  {
    name: 'SPEC-Q-246 20,000 ctx.chain calls stop at maxOutputDocuments, caught or not',
    expect: 'MAPPING_LIMIT',
    limits: { cpuMillis: 30_000, maxOutputDocuments: 1_000 },
    source: mapping(`    let calls = 0;
    for (let i = 0; i < 20_000; i++) { try { ctx.chain(ctx.newDoc()); calls++; } catch { /* swallowed */ } }
    return ctx.newDoc();`),
    verify: expectMessage(/chained more than 1000 documents \(limit maxOutputDocuments\)/),
  },
  {
    name: 'SPEC-Q-246 chained and emitted documents count together',
    expect: 'MAPPING_LIMIT',
    limits: { maxOutputDocuments: 100 },
    source: mapping(`    for (let i = 0; i < 60; i++) ctx.emit(ctx.newDoc());
    for (let i = 0; i < 60; i++) ctx.chain(ctx.newDoc());
    return ctx.newDoc();`),
    verify: expectMessage(/produced 121 output documents, more than 100/),
  },
  {
    name: 'chaining at the maximum chain depth stops at the first call, caught or not',
    expect: 'MAPPING_LIMIT',
    input: { chainDepth: 5 },
    source:
      mapping(`    for (let i = 0; i < 1_000; i++) { try { ctx.chain(ctx.newDoc()); } catch { /* swallowed */ } }
    return ctx.newDoc();`),
    verify: expectMessage(/maxChainDepth/),
  },
]);

describe('REQ-SCR-015 escape suite: a host read that never settles', () => {
  // WP-529 review follow-up. Time spent awaiting a host read is charged to neither the CPU budget
  // nor the wall-clock deadline, so a store call that never settles holds run() (and close(),
  // which waits for the run) for as long as it hangs. SPEC-Q-248 asks whether the runtime should
  // bound host reads; until it is decided, this test records the behaviour, and that the session
  // recovers once the read settles.
  it('REQ-SCR-003 SPEC-Q-248 run() waits for a hanging state read past the deadline, then recovers', async () => {
    const harness = configuredHarness();
    const session = await harness.runtime.open(ESCAPE_LIMITS);
    try {
      let release: () => void = () => {};
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const { host } = guardedHost(
        {},
        {
          state: {
            get: async () => {
              await gate;
              return null;
            },
          },
        },
      );
      const bundle = await harness.compile(
        mapping(`    const out = ctx.newDoc();
    out.add('h', { v: String(ctx.state.get('ns', 'k')) });
    return out;`),
      );
      const running = session.run(bundle, scriptInput(), host);
      const waitMs = ESCAPE_LIMITS.cpuMillis + WALL_CLOCK_ALLOWANCE_MILLIS + 500;
      const first = await Promise.race([
        running.then(() => 'settled'),
        new Promise((resolve) => setTimeout(() => resolve('pending'), waitMs)),
      ]);
      expect(first).toBe('pending');
      release();
      const result = await running;
      expect(result.outcome).toEqual({ kind: 'ok' });
      const next = await session.run(
        await harness.compile(NORMAL_MAPPING),
        scriptInput(),
        guardedHost().host,
      );
      expect(next.outcome).toEqual({ kind: 'ok' });
    } finally {
      await session.close();
    }
  });
});
