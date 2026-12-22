import type { ScriptHost, ScriptLimits, ScriptSession } from '@spur/ports';
import {
  DEFAULT_SCRIPT_LIMITS,
  fakeScriptHost,
  mapping,
  RUN_CLOCK,
  scriptInput,
} from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuickJsRuntime, MINIMAL_PRELUDE } from '../../src/index.ts';
import { compileBundle } from '../sandbox-helpers.ts';

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

async function runOnce(
  body: string,
  options: { limits?: Partial<ScriptLimits>; host?: ScriptHost } = {},
) {
  const session = await createQuickJsRuntime().open({
    ...DEFAULT_SCRIPT_LIMITS,
    ...options.limits,
  });
  sessions.push(session);
  return session.run(
    await compileBundle(mapping(body)),
    scriptInput(),
    options.host ?? fakeScriptHost(),
  );
}

async function open() {
  const session = await createQuickJsRuntime().open(DEFAULT_SCRIPT_LIMITS);
  sessions.push(session);
  return session;
}

const ROOT = '    return ctx.newDoc();';

describe('WP-202 host bridge and default prelude', () => {
  it('REQ-SCR-007 counters reuse an existing allocation and number later calls by call index', async () => {
    const input = scriptInput();
    const host = fakeScriptHost({
      counters: { seq: 10n },
      allocations: { [`${input.artifactId}/seq/0`]: 7n },
    });
    const result = await runOnce(
      `    const out = ctx.newDoc();
    out.add('n', { a: ctx.counters.next('seq'), b: ctx.counters.next('seq', { pad: 4 }), c: ctx.counters.next('other') });
    return out;`,
      { host },
    );
    expect(result.outputs[0]?.tree).toMatchObject({ c: [{ f: { a: '7', b: '0011', c: '1' } }] });
    expect(result.sideEffects.counters).toEqual([
      { key: 'seq', callIndex: 0, value: 7n },
      { key: 'seq', callIndex: 1, value: 11n },
      { key: 'other', callIndex: 0, value: 1n },
    ]);
  });

  it('REQ-SCR-006 state reads see the document’s own buffered writes', async () => {
    const host = fakeScriptHost({
      state: [{ namespace: 'n', key: 'k', value: 'old', version: 4 }],
    });
    const result = await runOnce(
      `    const out = ctx.newDoc();
    const before = ctx.state.get('n', 'k');
    ctx.state.set('n', 'k', 'new', { ttlSeconds: 60 });
    const after = ctx.state.get('n', 'k');
    ctx.state.delete('n', 'k');
    out.add('s', { before, after, gone: String(ctx.state.get('n', 'k')) });
    return out;`,
      { host },
    );
    expect(result.outputs[0]?.tree).toMatchObject({
      c: [{ f: { before: 'old', after: 'new', gone: 'null' } }],
    });
    expect(result.sideEffects.state).toEqual([
      { op: 'set', namespace: 'n', key: 'k', value: 'new', ttlSeconds: 60, expectVersion: 4 },
      { op: 'delete', namespace: 'n', key: 'k', expectVersion: 4 },
    ]);
  });

  it('REQ-SCR-004 bridge arguments are copied primitives and validated on the host side', async () => {
    const calls = [
      `(globalThis as any).__spurHost.lookup({ toString: () => 'list' }, 'k')`,
      `(globalThis as any).__spurHost.stateSet('n', 'k', '{not json')`,
      // The SDK checks the size first (WP-204); the host checks it again.
      `(globalThis as any).__spurHost.stateSet('n', 'k', JSON.stringify('x'.repeat(70 * 1024)))`,
      `(globalThis as any).__spurHost.log('info', 'm', '[1]')`,
      `(globalThis as any).__spurHost.log('debug', 'm')`,
      `(globalThis as any).__spurHost.counterNext(null)`,
    ];
    for (const call of calls) {
      const result = await runOnce(`    ${call};\n${ROOT}`);
      expect(result.outcome, call).toMatchObject({ kind: 'error', code: 'MAPPING_ERROR' });
      expect((result.outcome as { message: string }).message, call).toMatch(/TypeError/);
    }
    const replaced = await runOnce(`    (globalThis as any).__spurHost.now = () => 'x';
    const out = ctx.newDoc();
    out.add('t', { now: ctx.now() });
    return out;`);
    expect(replaced.outputs[0]?.tree).toMatchObject({ c: [{ f: { now: RUN_CLOCK } }] });
  });

  it('REQ-SCR-008 SDK and script errors keep their codes and locations', async () => {
    const missing = await runOnce(`    inn.require('BGM', '9999');\n${ROOT}`);
    expect(missing.outcome).toMatchObject({
      kind: 'error',
      code: 'FIELD_MISSING',
      location: { file: 'mapping.ts', line: 7 },
    });
    const code = await runOnce(`    ctx.codes.require('units', 'XYZ');\n${ROOT}`);
    expect(code.outcome).toMatchObject({
      code: 'MAPPING_ERROR',
      message: expect.stringMatching(/units/),
    });
    const notError = await runOnce(`    throw 42;`);
    expect(notError.outcome).toMatchObject({
      code: 'MAPPING_ERROR',
      message: expect.stringMatching(/not an Error/),
    });
    const session = await open();
    const topLevel = await session.run(
      await compileBundle(`throw new TypeError('at load');\nexport default 1;\n`),
      scriptInput(),
      fakeScriptHost(),
    );
    expect(topLevel.outcome).toMatchObject({
      code: 'MAPPING_ERROR',
      message: 'TypeError: at load',
      location: { file: 'mapping.ts', line: 1 },
    });
    const noDefault = await session.run(
      await compileBundle(`export const x = 1;\n`),
      scriptInput(),
      fakeScriptHost(),
    );
    expect(noDefault.outcome).toMatchObject({
      code: 'MAPPING_ERROR',
      message: expect.stringMatching(/defineMapping/),
    });
  });

  it('REQ-SCR-005 the default prelude is the SDK runtime and runs the section 10 shapes', async () => {
    expect(MINIMAL_PRELUDE).toContain('__spurPrelude');
    const result = await runOnce(
      `    const out = ctx.newDoc({ editype: 'xml', messageType: 'order' });
    out.set('header', { po: inn.value('BGM', '1004'), none: null });
    out.set('header', { route: ctx.route.code });
    const line = out.add('lines/line', { n: 1 });
    line.set('qty', 5).set('drop', null);
    out.add('lines/line').add('note', { text: line.rec + line.get('qty') + String(line.get('missing')) });
    out.add('counts', { lines: out.count('lines/line'), one: String(out.one('lines/line') !== null), none: String(out.one('nope/x')), all: out.all('lines/line').length, sub: line.all('x').length, subOne: String(line.one('x')) });
    return [out];`,
    );
    expect(result.outcome).toEqual({ kind: 'ok' });
    expect(result.outputs[0]).toMatchObject({ editype: 'xml', messageType: 'order' });
    expect(result.outputs[0]?.tree).toEqual({
      rec: 'order',
      f: {},
      c: [
        { rec: 'header', f: { po: 'PO-1', route: 'orders-in' } },
        {
          rec: 'lines',
          f: {},
          c: [
            { rec: 'line', f: { n: '1', qty: '5' } },
            { rec: 'line', f: {}, c: [{ rec: 'note', f: { text: 'line5null' } }] },
          ],
        },
        {
          rec: 'counts',
          f: { lines: '2', one: 'true', none: 'null', all: '2', sub: '0', subOne: 'null' },
        },
      ],
    });
    const none = await runOnce(`    ctx.setBusinessRef('B-1');`);
    expect(none).toMatchObject({ outcome: { kind: 'ok' }, outputs: [], businessRef: 'B-1' });
  });
});
