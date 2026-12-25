import { readFileSync } from 'node:fs';
import type { HookKind, ScriptInput, ScriptLimits, ScriptResult, ScriptSession } from '@spur/ports';
import {
  DEFAULT_SCRIPT_LIMITS,
  fakeScriptHost,
  hook,
  hookInput,
  mapping,
  RUN_CLOCK,
} from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuickJsRuntime, type QuickJsRuntimeOptions } from '../../src/index.ts';
import { hookLocation, MAX_HOOK_SOURCE } from '../../src/sandbox/result.ts';
import { hookLimits } from '../../src/sandbox/runtime.ts';
import { positionOf } from '../helpers.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-209: hook bundles in the QuickJS sandbox (CR-030). The port-level cases are in the shared
// contract suite (packages/ports/contract/script-runtime.ts); these add the sandbox's own path:
// return-value locations, limits, forged results and the fixtures under test/fixtures/hooks/.

const hookFixture = (name: string): string =>
  readFileSync(new URL(`../fixtures/hooks/${name}`, import.meta.url), 'utf8');

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function open(limits: Partial<ScriptLimits> = {}, options: QuickJsRuntimeOptions = {}) {
  const session = await createQuickJsRuntime(options).open({ ...DEFAULT_SCRIPT_LIMITS, ...limits });
  sessions.push(session);
  return session;
}

async function runHook(
  kind: HookKind,
  source: string,
  options: {
    limits?: Partial<ScriptLimits>;
    input?: Partial<ScriptInput>;
    runtime?: QuickJsRuntimeOptions;
  } = {},
): Promise<ScriptResult> {
  const session = await open(options.limits, options.runtime);
  return session.run(
    await compileBundle(source, 'hook'),
    hookInput(kind, options.input),
    fakeScriptHost(),
  );
}

function expectError(result: ScriptResult, code: string, message?: RegExp): void {
  expect(result.outcome).toMatchObject({ kind: 'error', code });
  if (message !== undefined) {
    expect((result.outcome as { message: string }).message).toMatch(message);
  }
  expect(result.hookValue).toBeUndefined();
  expect(result.outputs).toEqual([]);
  expect(result.emitted).toEqual([]);
  expect(result.chained).toEqual([]);
  expect(result.sideEffects).toEqual({ counters: [], state: [] });
}

const locationOf = (result: ScriptResult) =>
  (result.outcome as { location?: { file: string; line: number; column: number } }).location;

const ordersDoc = (po: string): ScriptInput['document'] => ({
  editype: 'edifact',
  messageType: 'ORDERS_D96A',
  tree: { rec: 'ROOT', f: {}, c: [{ rec: 'BGM', f: { '1004': po } }] },
});

describe('WP-209 hook runs in the QuickJS sandbox', () => {
  it('REQ-SCR-012 CR-030 AC1 the filename fixture names the file after its control reference', async () => {
    const result = await runHook('outboundFilename', hookFixture('order-filename.ts'));
    expect(result).toEqual({
      outcome: { kind: 'ok' },
      hookValue: 'ORD_000000123.edi',
      outputs: [],
      emitted: [],
      chained: [],
      logs: [],
      sideEffects: { counters: [], state: [] },
    });
  });

  it('REQ-SCR-012 CR-030 AC1 a filename hook does not read input.document and gets a frozen file', async () => {
    const result = await runHook(
      'outboundFilename',
      hook(
        'outboundFilename',
        `    try { (file as any).controlRef = 'changed'; } catch { /* frozen */ }
    return file.controlRef + '_' + file.messageType + '_' + String(Object.isFrozen(file));`,
      ),
      { input: { document: ordersDoc('PO-9') } },
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.hookValue).toBe('000000123_850_true');
  });

  it('REQ-SCR-012 CR-030 AC2 the filter and override fixtures return a boolean and fields', async () => {
    const filter = hookFixture('bgm-filter.ts');
    const yes = await runHook('routeFilter', filter, { input: { document: ordersDoc('PO-1') } });
    expect(yes.hookValue).toBe(true);
    const no = await runHook('routeFilter', filter, { input: { document: ordersDoc('INV-1') } });
    expect(no.outcome).toEqual({ kind: 'ok' });
    expect(no.hookValue).toBe(false);
    const override = await runHook('envelopeOverride', hookFixture('acme-override.ts'));
    expect(override.outcome).toEqual({ kind: 'ok' });
    expect(override.hookValue).toEqual({ ISA06: 'ACME' });
    expect(override.logs).toEqual([
      { level: 'info', message: 'override for route', data: { route: 'orders-in' } },
    ]);
  });

  it('REQ-SCR-012 CR-030 AC3 writes to the input document stay in the hook', async () => {
    const input = ordersDoc('PO-1');
    const result = await runHook(
      'routeFilter',
      hook(
        'routeFilter',
        `    doc.set('BGM', { '1004': 'CHANGED' });\n    return doc.value('BGM', '1004') === 'CHANGED';`,
      ),
      { input: { document: input } },
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.hookValue).toBe(true);
    expect(JSON.stringify(result)).not.toContain('CHANGED');
    expect(input).toEqual(ordersDoc('PO-1'));
  });

  it('REQ-SCR-012 CR-030 Q-387 AC3 an invalid return is MAPPING_ERROR at the return statement', async () => {
    const cases: Array<[HookKind, string, RegExp]> = [
      ['outboundFilename', `''`, /valid remote filename/],
      ['outboundFilename', `'a/b'`, /valid remote filename/],
      ['outboundFilename', `'n'.repeat(256)`, /at most 255 characters/],
      ['outboundFilename', `42 as unknown as string`, /returned a number, not a string/],
      ['outboundFilename', `undefined as unknown as string`, /returned undefined, not a string/],
      ['routeFilter', `1 as unknown as boolean`, /returned a number, not a boolean/],
      ['routeFilter', `'true' as unknown as boolean`, /returned a string, not a boolean/],
      ['routeFilter', `new Boolean(true) as unknown as boolean`, /not a boolean/],
      ['envelopeOverride', `['ACME'] as unknown as Record<string, string>`, /an array/],
      ['envelopeOverride', `null as unknown as Record<string, string>`, /null/],
      ['envelopeOverride', `{ ISA06: 5 } as unknown as Record<string, string>`, /a number/],
      ['envelopeOverride', `{ isa06: 'ACME' }`, /ISA06/],
      ['envelopeOverride', `{ 'UNB.S2.0004': 'ACME' }`, /addresses/],
      ['envelopeOverride', `{ ISA6: 'ACME' }`, /addresses/],
      ['envelopeOverride', `new Map() as unknown as Record<string, string>`, /not a plain object/],
      [
        'envelopeOverride',
        `Object.defineProperty({}, 'ISA06', { get: () => 'ACME', enumerable: true })`,
        /accessor property/,
      ],
      [
        'envelopeOverride',
        `{ [Symbol('s')]: 'x' } as unknown as Record<string, string>`,
        /symbol key/,
      ],
    ];
    for (const [kind, value, message] of cases) {
      const source = hook(kind, `    const unused = 1;\n    return ${value};`);
      const result = await runHook(kind, source);
      expectError(result, 'MAPPING_ERROR', message);
      // The message names the rule, never the value.
      expect((result.outcome as { message: string }).message, value).not.toContain('a/b');
      expect(locationOf(result), value).toEqual({
        file: 'mapping.ts',
        ...positionOf(source, 'return'),
      });
    }
    // Seventeen runs, each on its own session: room for a loaded machine.
  }, 60_000);

  it('REQ-SCR-008 CR-030 AC3 an arrow function without return is located at its expression', async () => {
    const source = hookFixture('arrow-filename.ts');
    const result = await runHook('outboundFilename', source);
    expectError(result, 'MAPPING_ERROR', /valid remote filename/);
    expect(locationOf(result)).toEqual({ file: 'mapping.ts', ...positionOf(source, '`${file') });
  });

  it('REQ-SCR-008 CR-030 AC3 a hook with several returns is located at the function', async () => {
    const source = hook(
      'routeFilter',
      `    if (doc.value('BGM', '1004') === 'x') return true;\n    return 0 as unknown as boolean;`,
    );
    const result = await runHook('routeFilter', source);
    expectError(result, 'MAPPING_ERROR', /not a boolean/);
    expect(locationOf(result)).toEqual({ file: 'mapping.ts', ...positionOf(source, 'matches') });
  });

  it('REQ-SCR-008 AC8 an error thrown in a hook carries the TypeScript file, line and column', async () => {
    const source = hookFixture('throws-at.ts');
    const result = await runHook('routeFilter', source);
    expectError(result, 'MAPPING_ERROR', /no route for this order/);
    const location = locationOf(result);
    const { line } = positionOf(source, 'throw new Error');
    expect(location).toMatchObject({ file: 'mapping.ts', line });
    const text = source.split('\n')[line - 1] ?? '';
    const candidates = ['throw', 'new Error', 'Error('].map((t) => text.indexOf(t) + 1);
    expect(candidates).toContain(location?.column);
  });

  it('REQ-SCR-003 SPEC-Q-390 AC7 a runaway hook is MAPPING_TIMEOUT and a memory bomb MAPPING_MEMORY', async () => {
    const loop = await runHook('routeFilter', hook('routeFilter', '    for (;;) {}'), {
      limits: { cpuMillis: 200 },
    });
    expectError(loop, 'MAPPING_TIMEOUT', /cpuMillis/);
    const bomb = await runHook(
      'routeFilter',
      hook(
        'routeFilter',
        `    const keep: Uint8Array[] = [];\n    for (;;) keep.push(new Uint8Array(4 * 1024 * 1024));`,
      ),
      { limits: { memoryBytes: 16 * 1024 * 1024, cpuMillis: 120_000 } },
    );
    expectError(bomb, 'MAPPING_MEMORY', /memoryBytes/);
    const deep = await runHook(
      'routeFilter',
      hook(
        'routeFilter',
        '    return deeper(0) > 0;',
        'function deeper(n: number): number { return deeper(n + 1) + 1; }',
      ),
    );
    expectError(deep, 'MAPPING_MEMORY', /stackBytes/);
  });

  it('REQ-SCR-003 SPEC-Q-390 AC7 fail and require keep their own outcomes, with a location for require', async () => {
    const failed = await runHook(
      'envelopeOverride',
      hook('envelopeOverride', `    return ctx.fail('X1', 'm');`),
    );
    expect(failed.outcome).toEqual({ kind: 'fail', tenantCode: 'X1', message: 'm' });
    expect(failed.hookValue).toBeUndefined();
    // A caught fail still ends the run as fail, whatever the hook returns afterwards.
    const caught = await runHook(
      'routeFilter',
      hook(
        'routeFilter',
        `    try { ctx.fail('X2', 'n'); } catch { /* ignored */ }\n    return true;`,
      ),
    );
    expect(caught.outcome).toEqual({ kind: 'fail', tenantCode: 'X2', message: 'n' });
    expect(caught.hookValue).toBeUndefined();
    const source = hook('routeFilter', `    return doc.require('NOPE', '9999') === 'x';`);
    const missing = await runHook('routeFilter', source);
    expectError(missing, 'FIELD_MISSING');
    expect(locationOf(missing)).toMatchObject({ file: 'mapping.ts' });
  });

  it('CR-030 SPEC-Q-390 Limits a hook runs with no documents, chains or state writes, and reaching the chain bridge is MAPPING_ERROR', async () => {
    expect(hookLimits(DEFAULT_SCRIPT_LIMITS)).toEqual({
      ...DEFAULT_SCRIPT_LIMITS,
      maxOutputDocuments: 0,
      maxChainDepth: 0,
      maxStateWrites: 0,
    });
    const chained = await runHook(
      'routeFilter',
      hook(
        'routeFilter',
        `    try { (globalThis as any).__spurHost.chain(); } catch { /* swallowed */ }\n    return true;`,
      ),
    );
    expectError(chained, 'MAPPING_ERROR', /cannot chain documents.*read-only/);
    // An SDK error carrying MAPPING_LIMIT is MAPPING_ERROR in a hook too.
    const coded = await runHook(
      'routeFilter',
      hook(
        'routeFilter',
        `    throw Object.assign(new Error('forged'), { code: 'MAPPING_LIMIT' });`,
      ),
    );
    expectError(coded, 'MAPPING_ERROR', /forged/);
  });

  it('REQ-SCR-004 REQ-SCR-009 AC9 Date and Math.random in a hook are the replaced versions', async () => {
    const source = hook(
      'envelopeOverride',
      `    return { GS02: new Date().toISOString(), GS03: String(Date.now()), ISA02: String(Math.random()) };`,
    );
    const first = await runHook('envelopeOverride', source);
    expect(first.outcome).toEqual({ kind: 'ok' });
    const fields = first.hookValue as Record<string, string>;
    expect(fields.GS02).toBe(RUN_CLOCK);
    expect(fields.GS03).toBe(String(Date.parse(RUN_CLOCK)));
    const again = await runHook('envelopeOverride', source);
    expect(again.hookValue).toEqual(first.hookValue);
  });

  it('REQ-SCR-012 CR-030 AC5 a defineHook result in a mapping bundle is MAPPING_ERROR', async () => {
    const session = await open();
    const result = await session.run(
      await compileBundle(hook('routeFilter', '    return true;'), 'mapping'),
      hookInput('routeFilter', { hook: undefined }),
      fakeScriptHost(),
    );
    expect(result.outcome).toMatchObject({
      kind: 'error',
      code: 'MAPPING_ERROR',
      message: expect.stringMatching(/defineHook result, not defineMapping/),
    });
  });

  it('REQ-SCR-012 CR-030 AC5 an object shaped like a hook but not from defineHook is MAPPING_ERROR', async () => {
    const result = await runHook(
      'routeFilter',
      `export default { kind: 'routeFilter', matches() { return true; } };\n`,
    );
    expectError(result, 'MAPPING_ERROR', /not a defineHook result/);
    const bad = await runHook(
      'routeFilter',
      hook('routeFilter', '    return true;').replace(
        "kind: 'routeFilter'",
        "kind: 'routeFilters'",
      ),
    );
    expectError(bad, 'MAPPING_ERROR', /defineHook kind must be/);
  });

  describe('REQ-CON-003 the host checks a forged hook result', () => {
    /** A prelude whose `run` returns `payload`, an expression over `input`. */
    const prelude = (payload: string) =>
      `globalThis.__spurSdk = { defineMapping: (d) => d, defineHook: (d) => d };
globalThis.__spurPrelude = { run(def, inputJson) { const input = JSON.parse(inputJson); return ${payload}; } };`;
    const result = (fields: Record<string, unknown>) =>
      `JSON.stringify(${JSON.stringify({ outcome: { kind: 'ok' }, outputs: [], emitted: [], chained: [], ...fields })})`;
    const filter = hook('routeFilter', '    return true;');

    it('REQ-CON-003 CR-030 a forged value of the wrong type, no value, or a skip is MAPPING_ERROR', async () => {
      const cases: Array<[string, RegExp]> = [
        [result({ hook: { value: 'true' } }), /not true or false/],
        [result({ hook: { value: 1 } }), /not true or false/],
        [result({}), /no value for the routeFilter hook/],
        [
          `JSON.stringify({ outcome: { kind: 'skip', reason: 'r' }, outputs: [], emitted: [], chained: [] })`,
          /cannot skip/,
        ],
        [result({ hook: { value: true, extra: 1 } }), /invalid result/],
      ];
      for (const [payload, message] of cases) {
        const r = await runHook('routeFilter', filter, { runtime: { prelude: prelude(payload) } });
        expectError(r, 'MAPPING_ERROR', message);
      }
    });

    it('REQ-CON-003 CR-030 SPEC-Q-390 forged documents from a hook are MAPPING_ERROR', async () => {
      const doc = { editype: 'json', messageType: 'x', tree: { rec: 'x', f: {} } };
      for (const list of ['outputs', 'emitted', 'chained']) {
        const r = await runHook('routeFilter', filter, {
          runtime: { prelude: prelude(result({ [list]: [doc], hook: { value: true } })) },
        });
        expectError(r, 'MAPPING_ERROR', /hooks make no documents|ctx\.chain reported/);
      }
      const many = await runHook('routeFilter', filter, {
        runtime: {
          prelude: prelude(result({ outputs: Array(20_001).fill(doc), hook: { value: true } })),
        },
      });
      expectError(many, 'MAPPING_ERROR');
    });

    it('REQ-CON-003 REQ-SCR-008 a forged hook source over the cap gets no location', async () => {
      const r = await runHook('routeFilter', filter, {
        runtime: {
          prelude: prelude(result({ hook: { value: 1, source: 'x'.repeat(70_000) } })),
        },
      });
      expectError(r, 'MAPPING_ERROR', /not true or false/);
      expect(locationOf(r)).toBeUndefined();
    });

    it('REQ-CON-003 CR-030 forged override keys and filename values get the host rule', async () => {
      const override = await runHook(
        'envelopeOverride',
        hook('envelopeOverride', '    return {};'),
        {
          runtime: { prelude: prelude(result({ hook: { value: { 'bad key': 'x' } } })) },
        },
      );
      expectError(override, 'MAPPING_ERROR', /envelope field addresses/);
      // JSON text with a __proto__ key: Zod's record alone would drop it unchecked.
      const proto = await runHook('envelopeOverride', hook('envelopeOverride', '    return {};'), {
        runtime: {
          prelude: `globalThis.__spurSdk = { defineHook: (d) => d };
globalThis.__spurPrelude = { run() { return '{"outcome":{"kind":"ok"},"outputs":[],"emitted":[],"chained":[],"hook":{"value":{"__proto__":"x","ISA06":"A"}}}'; } };`,
        },
      });
      expectError(proto, 'MAPPING_ERROR', /envelope field addresses/);
      const name = await runHook('outboundFilename', hook('outboundFilename', `    return 'x';`), {
        runtime: { prelude: prelude(result({ hook: { value: '..' } })) },
      });
      expectError(name, 'MAPPING_ERROR', /valid remote filename/);
    });

    it('REQ-CON-003 CR-030 a hook value in a mapping result is MAPPING_ERROR', async () => {
      const session = await open({}, { prelude: prelude(result({ hook: { value: true } })) });
      const r = await session.run(
        await compileBundle(mapping('    return ctx.newDoc();')),
        hookInput('routeFilter', { hook: undefined }),
        fakeScriptHost(),
      );
      expect(r.outcome).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
      expect(r.hookValue).toBeUndefined();
    });
  });

  it('REQ-SCR-008 hookLocation needs the function text in the bundle and a source map', () => {
    expect(hookLocation(undefined, 'x', '{}')).toBeUndefined();
    expect(hookLocation('f() {}', 'g() {}', '{}')).toBeUndefined();
    expect(hookLocation('f() {}', 'f() {}', undefined)).toBeUndefined();
    expect(hookLocation('f() {}', 'f() {}', 'not a map')).toBeUndefined();
    const long = `f() { ${'x'.repeat(MAX_HOOK_SOURCE)} }`;
    expect(
      hookLocation(long, long, '{"version":3,"sources":[],"names":[],"mappings":""}'),
    ).toBeUndefined();
  });
});
