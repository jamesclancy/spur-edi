import { SANDBOX_PRELUDE } from '@spur/mapping-sdk/sandbox-prelude';
import type { ScriptHost, ScriptLimits, ScriptSession } from '@spur/ports';
import {
  DEFAULT_SCRIPT_LIMITS,
  expectSpurError,
  fakeScriptHost,
  mapping,
  scriptInput,
} from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createQuickJsRuntime,
  MAX_LOG_BYTES,
  MAX_LOG_ENTRIES,
  type QuickJsRuntimeOptions,
} from '../../src/index.ts';
import { compileBundle } from '../sandbox-helpers.ts';

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function open(limits: Partial<ScriptLimits> = {}, options: QuickJsRuntimeOptions = {}) {
  const session = await createQuickJsRuntime(options).open({ ...DEFAULT_SCRIPT_LIMITS, ...limits });
  sessions.push(session);
  return session;
}

async function runOnce(
  body: string,
  options: {
    limits?: Partial<ScriptLimits>;
    runtime?: QuickJsRuntimeOptions;
    host?: ScriptHost;
  } = {},
) {
  const session = await open(options.limits, options.runtime);
  return session.run(
    await compileBundle(mapping(body)),
    scriptInput(),
    options.host ?? fakeScriptHost(),
  );
}

const ROOT = '    return ctx.newDoc();';

/** A prelude whose `run` returns `payload` (an expression over `input`). */
const preludeReturning = (payload: string) =>
  `globalThis.__spurSdk = { defineMapping: (d) => d };
globalThis.__spurPrelude = { run(mapping, inputJson) { const input = JSON.parse(inputJson); return ${payload}; } };`;

const valid = (tree: unknown) =>
  `JSON.stringify({ outcome: { kind: 'ok' }, outputs: [{ editype: 'json', messageType: 'x', tree: ${JSON.stringify(tree)} }], emitted: [], chained: [] })`;

describe('WP-202 QuickJS host', () => {
  it('REQ-CON-003 AC10 malformed prelude output is rejected with MAPPING_ERROR', async () => {
    const cases: Array<[string, RegExp]> = [
      [`'not json'`, /not JSON/],
      [`42`, /no JSON text/],
      [`JSON.stringify({ outcome: { kind: 'ok' } })`, /invalid result at outputs/],
      [
        `JSON.stringify({ outcome: { kind: 'error' }, outputs: [], emitted: [], chained: [] })`,
        /invalid result at outcome/,
      ],
      [valid({ rec: '', f: {} }), /invalid tree in outputs\[0\]/],
      [valid({ rec: 'A', f: { x: 1 } }), /invalid tree in outputs\[0\]/],
      [valid({ rec: 'A', f: {}, extra: true }), /invalid tree in outputs\[0\]/],
    ];
    for (const [payload, message] of cases) {
      const result = await runOnce(ROOT, { runtime: { prelude: preludeReturning(payload) } });
      expect(result.outcome, payload).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
      expect((result.outcome as { message: string }).message, payload).toMatch(message);
      expect(result.outputs, payload).toEqual([]);
    }
    const ok = await runOnce(ROOT, {
      runtime: { prelude: preludeReturning(valid({ rec: 'A', f: { x: '1' } })) },
    });
    expect(ok.outputs[0]?.tree).toEqual({ rec: 'A', f: { x: '1' } });
  });

  it('REQ-CON-003 a prelude without __spurPrelude.run fails the run with INTERNAL', async () => {
    const session = await open({}, { prelude: 'globalThis.__spurSdk = {};' });
    await expectSpurError(
      session.run(await compileBundle(mapping(ROOT)), scriptInput(), fakeScriptHost()),
      'INTERNAL',
    );
  });

  it('REQ-CON-003 invalid limits, bundle, input or run clock are refused', async () => {
    await expectSpurError(
      createQuickJsRuntime().open({ ...DEFAULT_SCRIPT_LIMITS, cpuMillis: 0 }),
      'CONFIG_INVALID',
    );
    const session = await open();
    const bundle = await compileBundle(mapping(ROOT));
    await expectSpurError(
      session.run({ ...bundle, kind: 'plugin' as 'hook' }, scriptInput(), fakeScriptHost()),
      'CONFIG_INVALID',
    );
    await expectSpurError(
      session.run(bundle, scriptInput({ chainDepth: -1 }), fakeScriptHost()),
      'CONFIG_INVALID',
    );
    await expectSpurError(
      session.run(bundle, scriptInput(), fakeScriptHost({ now: 'soon' })),
      'INTERNAL',
    );
  });

  it('REQ-CON-006 the CPU budget reads the injected timer and leaves out host reads', async () => {
    let now = 0;
    const timer = () => now;
    const host = fakeScriptHost({ state: [{ namespace: 'n', key: 'k', value: 1, version: 1 }] });
    const slowRead = host.state.get;
    host.state.get = async (namespace, key) => {
      now += 60_000;
      return slowRead(namespace, key);
    };
    const reads = await runOnce(
      `    ctx.state.get('n', 'k');\n    ctx.state.get('n', 'j');\n${ROOT}`,
      {
        limits: { cpuMillis: 1_000 },
        runtime: { timer },
        host,
      },
    );
    expect(reads.outcome).toEqual({ kind: 'ok' });
    const looping = await runOnce(`    for (let i = 0; i < 1e9; i++) {}\n${ROOT}`, {
      limits: { cpuMillis: 1_000 },
      runtime: {
        timer: () => {
          now += 100;
          return now;
        },
      },
    });
    expect(looping.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    expect((looping.outcome as { message: string }).message).toMatch(/cpuMillis/);
  });

  it('REQ-SCR-003 the bootstrap, prelude and seal are not charged to the mapping cpuMillis', async () => {
    // The prelude spins well past the mapping's 50 ms budget before it defines the SDK.
    const prelude = `for (let i = 0; i < 3e6; i++) {}\n${SANDBOX_PRELUDE}`;
    const session = await open({ cpuMillis: 50 }, { prelude });
    const started = performance.now();
    const result = await session.run(
      await compileBundle(mapping(ROOT)),
      scriptInput(),
      fakeScriptHost(),
    );
    const elapsed = performance.now() - started;
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(elapsed).toBeGreaterThan(50);
    // The mapping's own loop is still stopped by its budget.
    const looping = await session.run(
      await compileBundle(mapping(`    for (;;) {}\n${ROOT}`)),
      scriptInput(),
      fakeScriptHost(),
    );
    expect(looping.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
  });

  it('REQ-SCR-002 contexts are disposed after every run, whatever the outcome', async () => {
    // Each run keeps 1 MB alive in its context; without disposal 30 runs would pass 8 MB.
    const session = await open({ memoryBytes: 8 * 1024 * 1024 });
    const bundle = await compileBundle(
      mapping(`    (globalThis as any).keep = new Uint8Array(1024 * 1024);
    if (inn.value('BGM', '1004') === 'PO-odd') throw new Error('odd');
${ROOT}`),
    );
    for (let i = 0; i < 30; i++) {
      const odd = i % 2 === 1;
      const input = scriptInput({
        document: {
          editype: 'edifact',
          messageType: 'ORDERS_D96A',
          tree: {
            rec: 'ROOT',
            f: {},
            c: [{ rec: 'BGM', f: { '1004': odd ? 'PO-odd' : 'PO-even' } }],
          },
        },
      });
      const result = await session.run(bundle, input, fakeScriptHost());
      expect(result.outcome.kind).toBe(odd ? 'error' : 'ok');
    }
  });

  it('REQ-SCR-002 runs on one session are serialised', async () => {
    const session = await open();
    const bundle = await compileBundle(
      mapping(
        `    const out = ctx.newDoc();\n    out.add('n', { v: ctx.counters.next('c') });\n    return out;`,
      ),
    );
    const results = await Promise.all(
      [1, 2, 3].map(() => session.run(bundle, scriptInput(), fakeScriptHost())),
    );
    for (const r of results)
      expect(r.sideEffects.counters).toEqual([{ key: 'c', callIndex: 0, value: 1n }]);
  });

  it('Q-228 AC14 more than 1,000 log entries keeps 1,000 and adds one warning with the count', async () => {
    const host = fakeScriptHost();
    const result = await runOnce(
      `    for (let i = 0; i < 1005; i++) ctx.log.info('entry ' + i);\n${ROOT}`,
      { host },
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.logs).toHaveLength(MAX_LOG_ENTRIES + 1);
    expect(result.logs[MAX_LOG_ENTRIES - 1]?.message).toBe('entry 999');
    expect(result.logs.at(-1)).toMatchObject({
      level: 'warn',
      message: expect.stringMatching(/Dropped 5 /),
      data: { dropped: 5 },
    });
    expect(host.logged).toEqual(result.logs);
  });

  it('Q-228 AC14 more than 1 MB of log text keeps the entries up to the cap and adds a warning', async () => {
    const result = await runOnce(
      `    const big = 'x'.repeat(400 * 1024);
    ctx.log.info(big);
    ctx.log.warn('small', { big });
    ctx.log.info(big);
    ctx.log.info('after');
${ROOT}`,
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.logs.map((l) => l.message.length)).toEqual([
      400 * 1024,
      5,
      5,
      expect.any(Number),
    ]);
    const kept = result.logs
      .slice(0, -1)
      .reduce((n, l) => n + l.message.length + (l.data ? JSON.stringify(l.data).length : 0), 0);
    expect(kept).toBeLessThanOrEqual(MAX_LOG_BYTES);
    expect(result.logs.at(-1)?.data).toEqual({ dropped: 1 });
  });

  it('REQ-SCR-003 long native calls past cpuMillis give MAPPING_TIMEOUT, never ok (Q-237)', async () => {
    // One JSON.parse of a million-element array is a single native call that QuickJS does not
    // interrupt; the budget is checked again after the run.
    const native = await runOnce(
      `    ctx.counters.next('seq');
    const text = '[' + '1,'.repeat(1_000_000) + '1]';
    JSON.parse(text);
    JSON.parse(text);
${ROOT}`,
      { limits: { cpuMillis: 20 } },
    );
    expect(native.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
    expect(native.outputs).toEqual([]);
    expect(native.sideEffects).toEqual({ counters: [], state: [] });
    // The same with the injected timer: time jumps inside one host call, after which the script
    // returns at once.
    let now = 0;
    const host = fakeScriptHost();
    const lookup = host.codes.lookup;
    host.codes.lookup = (list, key) => {
      now += 10_000;
      return lookup(list, key);
    };
    const jumped = await runOnce(`    ctx.codes.lookup('units', 'PCE');\n${ROOT}`, {
      limits: { cpuMillis: 1_000 },
      runtime: { timer: () => now },
      host,
    });
    expect(jumped.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_TIMEOUT' });
  });

  it('REQ-SCR-004 a failing host read stops the run with SpurError INTERNAL, caught or not', async () => {
    const secret = 'store throttled at /var/task/secret-path';
    const failing = (): ScriptHost => {
      const host = fakeScriptHost();
      host.codes.lookup = () => {
        throw new Error(secret);
      };
      host.state.get = async () => {
        throw new Error(secret);
      };
      host.counters.read = () => Promise.reject(new Error(secret));
      return host;
    };
    const calls = [
      `ctx.codes.lookup('units', 'PCE')`,
      `ctx.state.get('ns', 'k')`,
      `ctx.counters.next('seq')`,
    ];
    for (const call of calls) {
      for (const body of [
        `    ${call};\n${ROOT}`,
        `    let v = 'fallback';\n    try { v = String(${call}); } catch { /* swallowed */ }\n    const out = ctx.newDoc();\n    out.add('v', { v });\n    return out;`,
      ]) {
        const session = await open();
        const error = await session
          .run(await compileBundle(mapping(body)), scriptInput(), failing())
          .then(
            () => undefined,
            (e: unknown) => e as { name: string; code: string; message: string; cause: Error },
          );
        expect(error, body).toMatchObject({ name: 'SpurError', code: 'INTERNAL' });
        expect(error?.message).not.toContain('secret');
        expect(error?.cause.message).toBe(secret);
        // The session is still usable.
        const next = await session.run(
          await compileBundle(mapping(ROOT)),
          scriptInput(),
          fakeScriptHost(),
        );
        expect(next.outcome).toEqual({ kind: 'ok' });
      }
    }
    // The script itself only ever sees a generic message.
    const host = failing();
    host.codes.lookup = () => {
      throw new Error(secret);
    };
    const logged: string[] = [];
    host.log = (entry) => {
      logged.push(entry.message);
    };
    const session = await open();
    await session
      .run(
        await compileBundle(
          mapping(
            `    try { ctx.codes.lookup('u', 'k'); } catch (e) { ctx.log.info(String((e as Error).message)); }\n${ROOT}`,
          ),
        ),
        scriptInput(),
        host,
      )
      .catch(() => undefined);
    expect(logged.join()).not.toContain('secret');
  });
});
