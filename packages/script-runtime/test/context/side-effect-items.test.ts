import { MAX_SIDE_EFFECT_ITEMS } from '@spur/domain';
import type { ScriptResult } from '@spur/ports';
import { afterAll, describe, expect, it } from 'vitest';
import { ARTIFACT, closeSession, contextEnv, runBody, runHookBody, TENANT } from './helpers.ts';

// WP-202b: the sandbox counts the side-effect items of a run as ChainEffects.items does (one per
// state key written, one per counter call, one per counter) and stops at the 101st (Q-271).

afterAll(closeSession);

const ITEMS_MESSAGE =
  "The mapping's counters and state writes need more than 100 items; one document can commit 100";

/** A `map` body: the statements on the body's first line (line 7 of mapping.ts), then a doc. */
const body = (statements: string) => `    ${statements}\n    return ctx.newDoc();`;

function expectItemsLimit(result: ScriptResult) {
  expect(result.outcome).toMatchObject({
    kind: 'error',
    code: 'MAPPING_LIMIT',
    message: ITEMS_MESSAGE,
  });
  expect(result.sideEffects).toEqual({ counters: [], state: [] });
}

describe('WP-202b side-effect items in the sandbox', () => {
  it('REQ-SCR-003 Q-271 the limit is the shared 100', () => {
    expect(MAX_SIDE_EFFECT_ITEMS).toBe(100);
  });

  it('REQ-SCR-003 REQ-SCR-006 Q-271 AC1 100 distinct state keys run ok', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      body(`for (let i = 0; i < 100; i++) ctx.state.set('n', 'k' + i, i);`),
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.sideEffects.state).toHaveLength(100);
  });

  it('REQ-SCR-003 REQ-SCR-006 Q-271 AC1 101 state keys end in MAPPING_LIMIT with its location and no side effects', async () => {
    const { host, tracking } = contextEnv();
    const result = await runBody(
      body(
        `ctx.counters.next('inv'); for (let i = 0; i < 101; i++) ctx.state.set('n', 'k' + i, i);`,
      ),
      host(),
    );
    expectItemsLimit(result);
    expect(result.outcome).toMatchObject({ location: { file: 'mapping.ts', line: 7 } });
    // Nothing was committed or allocated, so nothing is left in the store.
    expect(await tracking.getState(TENANT, 'n', 'k0')).toBeNull();
    expect(await tracking.listCounterAllocations(TENANT, ARTIFACT)).toEqual([]);
  });

  it('REQ-SCR-003 Q-271 AC1 a delete of a new key counts as one item', async () => {
    const { host } = contextEnv();
    const run = (deletes: number) =>
      runBody(
        body(
          `for (let i = 0; i < 99; i++) ctx.state.set('n', 'k' + i, i); for (let i = 0; i < ${deletes}; i++) ctx.state.delete('n', 'd' + i);`,
        ),
        host(),
      );
    expect((await run(1)).outcome).toEqual({ kind: 'ok' });
    expectItemsLimit(await run(2));
  });

  it('REQ-SCR-003 Q-271 AC1 catching the error does not save the run', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      body(
        `for (let i = 0; i < 101; i++) { try { ctx.state.set('n', 'k' + i, i); } catch { /* ignored */ } }`,
      ),
      host(),
    );
    expectItemsLimit(result);
  });

  it('REQ-SCR-003 Q-271 AC2 500 writes to one key are one item and run ok', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      body(
        `for (let i = 0; i < 99; i++) ctx.state.set('n', 'k' + i, i); for (let i = 0; i < 500; i++) ctx.state.set('n', 'same', i);`,
      ),
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.sideEffects.state).toHaveLength(100);
  });

  it('REQ-SCR-003 Q-271 AC2 1,001 writes to one key still end with the state-write message', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      body(`for (let i = 0; i < 1001; i++) ctx.state.set('n', 'same', i);`),
      host(),
    );
    expect(result.outcome).toMatchObject({
      kind: 'error',
      code: 'MAPPING_LIMIT',
      message: 'The mapping made more than 1000 state writes (limit maxStateWrites)',
    });
    expect(result.sideEffects).toEqual({ counters: [], state: [] });
  });

  it('REQ-SCR-007 Q-271 AC3 50 calls on one counter are 51 items and run ok', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      body(
        `for (let i = 0; i < 50; i++) ctx.counters.next('a'); for (let i = 0; i < 49; i++) ctx.state.set('n', 'k' + i, i);`,
      ),
      host(),
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.sideEffects.counters).toHaveLength(50);
  });

  it('REQ-SCR-007 Q-271 AC3 50 calls on each of two counters are 102 items and end MAPPING_LIMIT', async () => {
    const { host } = contextEnv();
    const result = await runBody(
      body(
        `for (let i = 0; i < 50; i++) ctx.counters.next('a'); for (let i = 0; i < 50; i++) ctx.counters.next('b');`,
      ),
      host(),
    );
    expectItemsLimit(result);
  });

  it('REQ-SCR-007 Q-271 AC3 a counter with a reset counts once per period key', async () => {
    // 'daily' adds the run date to the key, so one key: 1 counter + 99 calls is exactly 100.
    const { host } = contextEnv();
    const run = (calls: number) =>
      runBody(
        body(`for (let i = 0; i < ${calls}; i++) ctx.counters.next('d', { reset: 'daily' });`),
        host(),
      );
    expect((await run(99)).outcome).toEqual({ kind: 'ok' });
    expectItemsLimit(await run(100));
  });

  it('REQ-SCR-012 Q-271 hooks make no side effects and are unaffected', async () => {
    const { host } = contextEnv();
    const result = await runHookBody(
      `    (globalThis as any).__spurHost.stateSet('n', 'k', '1');\n    return {};`,
      host(),
    );
    expect(result.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
  });
});
