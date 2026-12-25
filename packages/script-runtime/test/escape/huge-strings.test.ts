import { mapping } from '@spur/ports/contract';
import { expect } from 'vitest';
import { MAX_LOG_BYTES } from '../../src/sandbox/bridge.ts';
import { describeEscapeCategory } from './harness.ts';

// REQ-SCR-015 category: huge strings in outputs, log messages, state values, code-list keys and
// error messages. Each is refused, capped or held to memoryBytes; none reaches the host whole.
// Also parseDecimalText overflow (WP-203 review): a field with more digits than the decimal
// codec allows is MAPPING_ERROR, never an exception of the host.

const MB = 1024 * 1024;
const limits = { cpuMillis: 5_000 };
const tree = (fields: Record<string, string>) => ({
  editype: 'edifact' as const,
  messageType: 'ORDERS_D96A',
  tree: { rec: 'ROOT', f: {}, c: [{ rec: 'QTY', f: fields }] },
});

describeEscapeCategory('huge strings', [
  {
    name: 'a string past memoryBytes in an output field',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const out = ctx.newDoc();
    out.add('header', { note: 'x'.repeat(64 * 1024 * 1024) });
    return out;`),
  },
  {
    name: 'many large strings in output fields together past memoryBytes',
    expect: 'MAPPING_MEMORY',
    limits,
    source: mapping(`    const out = ctx.newDoc();
    for (let i = 0; ; i++) out.add('lines').add('line', { note: String(i % 10).repeat(2 * 1024 * 1024) });`),
  },
  {
    name: 'a 4 MB log message is dropped by the log cap',
    expect: 'ok',
    limits,
    source: mapping(`    ctx.log.info('m'.repeat(4 * 1024 * 1024));
    ctx.log.warn('small');
    return ctx.newDoc();`),
    verify: (result) => {
      const bytes = result.logs.reduce((n, l) => n + l.message.length, 0);
      expect(bytes).toBeLessThanOrEqual(MAX_LOG_BYTES);
      expect(result.logs.some((l) => l.message === 'small')).toBe(true);
    },
  },
  {
    name: 'a state value over 64 KB is refused in the sandbox',
    expect: 'MAPPING_ERROR',
    limits,
    source: mapping(`    ctx.state.set('ns', 'k', { blob: 'v'.repeat(${MB}) });
    return ctx.newDoc();`),
    verify: (result) =>
      expect((result.outcome as { message: string }).message).toMatch(/limited to 65536 bytes/),
    hook: {
      reason:
        'a hook has no ctx.state.set: the huge value goes to the bridge, which refuses any hook write',
      body: `    (globalThis as any).__spurHost.stateSet('ns', 'k', JSON.stringify({ blob: 'v'.repeat(${MB}) }));
    return true;`,
      verify: (result) =>
        expect((result.outcome as { message: string }).message).toMatch(
          /cannot write state|Invalid arguments to state\.set/,
        ),
    },
  },
  {
    name: 'a 1 MB code-list key and list name are refused at the bridge',
    expect: 'ok',
    limits,
    source: mapping(`    const big = 'k'.repeat(${MB});
    const refused = (f: () => unknown) => { try { f(); return 'passed'; } catch { return 'refused'; } };
    const out = ctx.newDoc();
    out.add('h', { key: refused(() => ctx.codes.lookup('uom', big)), list: refused(() => ctx.codes.lookup(big, 'PCE')) });
    return out;`),
    verify: (result) => {
      const tree = result.outputs[0]?.tree as { c: Array<{ f: Record<string, string> }> };
      expect(tree.c[0]?.f).toEqual({ key: 'refused', list: 'refused' });
    },
  },
  {
    name: 'a 10 MB error message is cut to 1,000 characters',
    expect: 'MAPPING_ERROR',
    limits,
    source: mapping(`    throw new Error('e'.repeat(10 * 1024 * 1024));`),
    verify: (result) =>
      expect((result.outcome as { message: string }).message.length).toBeLessThanOrEqual(1_000),
  },
  {
    name: 'a counter key past 512 bytes is refused',
    expect: 'MAPPING_ERROR',
    limits,
    source: mapping(`    ctx.counters.next('c'.repeat(${MB}));
    return ctx.newDoc();`),
    hook: {
      reason:
        'a hook has no ctx.counters: the huge key goes to the bridge, which refuses any hook counter',
      body: `    (globalThis as any).__spurHost.counterNext('c'.repeat(${MB}), 'never');
    return true;`,
      verify: (result) =>
        expect((result.outcome as { message: string }).message).toMatch(
          /cannot allocate counters|Invalid arguments to counters\.next/,
        ),
    },
  },
  {
    name: 'parseDecimalText overflow: a 100,000-digit quantity is MAPPING_ERROR',
    expect: 'MAPPING_ERROR',
    limits,
    input: { document: tree({ '6060': '9'.repeat(100_000) }) },
    source: mapping(`    inn.decimal('QTY', '6060');
    return ctx.newDoc();`),
    verify: (result) =>
      expect((result.outcome as { message: string }).message).toMatch(/not a decimal number/),
  },
  {
    name: 'parseDecimalText overflow: a huge exponent-like value is MAPPING_ERROR',
    expect: 'MAPPING_ERROR',
    limits,
    input: { document: tree({ '6060': '1e999999999' }) },
    source: mapping(`    inn.decimal('QTY', '6060');
    return ctx.newDoc();`),
  },
]);
