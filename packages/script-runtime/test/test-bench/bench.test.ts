import { readFileSync } from 'node:fs';
import { SpurError } from '@spur/domain';
import { grammarSource } from '@spur/grammar';
import type { ScriptRuntime } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import {
  type MappingTestCase,
  type MappingTestReport,
  mappingTestReportSchema,
  type RunMappingTestsOptions,
  runMappingTests,
  TEST_BENCH_DEFAULT_LIMITS,
} from '../../src/test-bench/index.ts';
import {
  ACME,
  bytes,
  countingRuntime,
  loadFolder,
  mappingSource,
  ORDERS,
  ORDERS_INPUT,
  SAMPLE_GRAMMARS,
  THREE_ORDERS_INPUT,
} from './helpers.ts';

// WP-205 part 1: the mapping test bench library (AC1 to AC9).

const run = (over: Partial<RunMappingTestsOptions> & Pick<RunMappingTestsOptions, 'cases'>) => {
  const runtime = over.runtime ?? countingRuntime();
  return runMappingTests({
    mapping: { source: mappingSource('return ctx.newDoc();'), from: ORDERS, to: ACME },
    grammars: SAMPLE_GRAMMARS,
    runtime,
    ...over,
  });
};

const testCase = (id: string, over: Partial<MappingTestCase> = {}): MappingTestCase => ({
  id,
  name: id,
  input: ORDERS_INPUT,
  expected: null,
  ctxFixture: {},
  ...over,
});

const byId = (report: MappingTestReport, id: string) => {
  const found = report.cases.find((c) => c.id === id);
  if (found === undefined) throw new Error(`no case ${id}`);
  return found;
};

describe('WP-205 test bench report', () => {
  it('REQ-SCR-011 AC1 one passing, one differing and one throwing case give passed 1, failed 2', async () => {
    const runtime = countingRuntime();
    const folder = loadFolder('orders-bench');
    const report = await run({ ...folder, runtime });
    expect(report.passed).toBe(1);
    expect(report.failed).toBe(2);
    expect(report.cases.map((c) => [c.id, c.passed])).toEqual([
      ['differs', false],
      ['pass', true],
      ['throws', false],
    ]);
    expect(byId(report, 'pass')).toMatchObject({ diff: null, error: null });
    expect(byId(report, 'differs').diff).toMatch(/\S/);
    expect(byId(report, 'differs').error).toBeNull();
    expect(byId(report, 'throws').error).not.toBeNull();
    expect(report.compileErrors).toEqual([]);
    expect(report.warnings).toEqual([]);
    // One session for the whole report (WP-529 notes), closed at the end.
    expect(runtime.opened).toBe(1);
    expect(runtime.closed).toBe(1);
    expect(mappingTestReportSchema.parse(report)).toEqual(report);
  });

  it('REQ-SCR-011 AC1 a passing case carries the produced tree as output', async () => {
    const folder = loadFolder('orders-pass');
    // The folder's mapping is the section 10 example, exactly as the spec writes it (Q-239).
    const spec = readFileSync(
      new URL('../../../../specs/sections/10-mapping-scripts.md', import.meta.url),
      'utf8',
    );
    expect(spec).toContain(folder.mapping.source.trim());
    const report = await run(folder);
    expect(report).toMatchObject({ passed: 2, failed: 0 });
    expect(byId(report, 'po-7001').output).toMatchObject({
      rec: 'acme_order_v1',
      c: [{ rec: 'header', f: { orderNumber: 'PO-7001', buyer: { id: 'ACME' } } }, {}, {}],
    });
    expect(byId(report, 'no-qty').output).toBeNull();
  });

  it('section-14 AC2 the diff names each differing node path and field with expected and actual values', async () => {
    const folder = loadFolder('orders-bench');
    const first = byId(await run(folder), 'differs').diff;
    expect(first).toBe(
      [
        '@@ document 1 lines[1]/line[1] item @@',
        '-ITEM-0009',
        '+ITEM-0001',
        '@@ document 1 lines[2]/line[1] quantity @@',
        '-13',
        '+12',
      ].join('\n'),
    );
    const second = byId(await run(folder), 'differs').diff;
    expect(second).toBe(first);
  });

  it('REQ-SCR-008 AC3 a throwing case carries MAPPING_ERROR, the message and the TypeScript location of the throw', async () => {
    const report = await run(loadFolder('orders-bench'));
    expect(byId(report, 'throws')).toMatchObject({
      passed: false,
      diff: null,
      output: null,
      error: {
        code: 'MAPPING_ERROR',
        message: expect.stringContaining('order THROW-1 cannot be mapped'),
        file: 'mapping.ts',
        // SPEC-Q-243: the column is where the Error is constructed (`new Error(` on the throw
        // line), not the `throw` keyword (column 5): the stack frame records construction.
        line: 7,
        column: 15,
      },
    });
  });

  it('REQ-SCR-001 AC4 a disallowed import fails every case with the diagnostic and runs nothing', async () => {
    const runtime = countingRuntime();
    const folder = loadFolder('orders-broken');
    const report = await run({
      ...folder,
      cases: [...folder.cases, testCase('second')],
      runtime,
    });
    expect(report).toMatchObject({ passed: 0, failed: 2 });
    expect(report.compileErrors).toEqual([
      {
        code: 'MAPPING_ERROR',
        message: expect.stringContaining('node:fs'),
        file: 'mapping.ts',
        line: 1,
        column: 30,
      },
    ]);
    for (const c of report.cases) {
      expect(c).toMatchObject({ passed: false, diff: null, output: null });
      expect(c.error).toEqual(report.compileErrors[0]);
    }
    expect(runtime.opened).toBe(0);
  });

  it('REQ-SCR-001 AC4 a syntax error fails every case with its line and column', async () => {
    const runtime = countingRuntime();
    const report = await run({
      mapping: {
        source: mappingSource('const x = ;\nreturn ctx.newDoc();'),
        from: ORDERS,
        to: ACME,
      },
      cases: [testCase('a'), testCase('b')],
      runtime,
    });
    expect(report.failed).toBe(2);
    expect(report.compileErrors[0]).toMatchObject({ code: 'MAPPING_ERROR', line: 7, column: 11 });
    expect(report.cases.map((c) => c.error?.line)).toEqual([7, 7]);
    expect(runtime.opened).toBe(0);
  });

  it('REQ-SCR-001 AC4 @lib modules are compiled in from the map the caller passes', async () => {
    const report = await run({
      mapping: {
        source: mappingSource(
          `const out = ctx.newDoc();
out.set('header', { orderNumber: shout(inn.require('BGM', '1004')) });
return out;`,
          "import { shout } from '@lib/text';",
        ),
        from: ORDERS,
        to: ACME,
      },
      libModules: { '@lib/text': "export const shout = (s: string) => s + '!';" },
      cases: [testCase('lib')],
    });
    expect(report.compileErrors).toEqual([]);
    expect(byId(report, 'lib').output).toMatchObject({
      c: [{ rec: 'header', f: { orderNumber: 'PO-7001!' } }],
    });
  });
});

describe('WP-205 fixtures reach the mapping', () => {
  const READ_ALL = `const out = ctx.newDoc();
const daily = ctx.counters.next('daily', { reset: 'daily' });
out.set('header', {
  route: ctx.route.code,
  from: JSON.stringify(ctx.partners.from),
  to: JSON.stringify(ctx.partners.to),
  envelope: JSON.stringify(ctx.envelope),
  now: ctx.now(),
  date: new Date().toISOString(),
  uom: String(ctx.codes.lookup('uom', 'PCE', 'x12')),
  po: ctx.counters.next('po'),
  daily,
  state: JSON.stringify(ctx.state.get('orders', 'last')),
  missing: JSON.stringify(ctx.state.get('orders', 'none')),
  random: String(Math.random()),
});
return out;`;

  it('Q-227 AC5 route, partners, envelope, now, code lists, counters and state are what ctx returns', async () => {
    const report = await run({
      mapping: { source: mappingSource(READ_ALL), from: ORDERS, to: ACME },
      cases: [
        testCase('all', {
          ctxFixture: {
            route: { code: 'R-ORDERS' },
            partners: {
              from: { code: 'ACME', name: 'Acme Corp', attributes: { gln: '5412345000013' } },
              to: { code: 'SUPP' },
            },
            envelope: {
              controlRef: 'IC0001',
              test: true,
              sender: { qualifier: 'ZZ', value: 'SPURBUYER' },
            },
            now: '2026-12-22T10:30:00+01:00',
            randomSeed: 'seed-1',
            codeLists: { uom: { columns: ['x12'], entries: { PCE: { x12: 'EA' } } } },
            counters: { po: 41, 'daily@20261222': '7' },
            state: { orders: { last: { po: 'PO-7000', lines: 3 } } },
          },
        }),
      ],
    });
    const header = (byId(report, 'all').output as { c: Array<{ f: Record<string, string> }> }).c[0]
      ?.f;
    expect(header).toMatchObject({
      route: 'R-ORDERS',
      from: JSON.stringify({
        code: 'ACME',
        name: 'Acme Corp',
        attributes: { gln: '5412345000013' },
      }),
      to: JSON.stringify({ code: 'SUPP', name: 'To partner', attributes: {} }),
      envelope: JSON.stringify({
        test: true,
        controlRef: 'IC0001',
        sender: { qualifier: 'ZZ', value: 'SPURBUYER' },
      }),
      now: '2026-12-22T09:30:00.000Z',
      date: '2026-12-22T09:30:00.000Z',
      uom: 'EA',
      // Start values (Q-227): the first next() returns the fixture value itself.
      po: '41',
      daily: '7',
      state: JSON.stringify({ po: 'PO-7000', lines: 3 }),
      missing: 'null',
    });
  });

  it('Q-227 AC5 an empty fixture runs with the documented defaults', async () => {
    const report = await run({
      mapping: { source: mappingSource(READ_ALL), from: ORDERS, to: ACME },
      cases: [testCase('defaults'), testCase('again')],
    });
    const header = (id: string) =>
      (byId(report, id).output as { c: Array<{ f: Record<string, string> }> }).c[0]?.f;
    expect(header('defaults')).toMatchObject({
      route: 'TEST',
      from: JSON.stringify({ code: 'FROM', name: 'From partner', attributes: {} }),
      envelope: JSON.stringify({ test: false }),
      now: '2026-01-01T00:00:00.000Z',
      uom: 'null',
      po: '1',
      state: 'null',
    });
    // The same fixture gives the same random sequence (REQ-SCR-009).
    expect(header('again')?.random).toBe(header('defaults')?.random);
  });

  it('Q-016 REQ-CON-003 AC5 an invalid fixture fails its case with the field path', async () => {
    const report = await run({
      cases: [
        testCase('unknown', { ctxFixture: { rout: { code: 'X' } } }),
        testCase('type', { ctxFixture: { envelope: { test: 'yes' } } }),
        testCase('secret', {
          ctxFixture: { partners: { from: { code: 'A', attributes: { apiToken: 'x' } } } },
        }),
        testCase('ok'),
      ],
    });
    expect(report).toMatchObject({ passed: 0, failed: 4 });
    const error = (id: string) => byId(report, id).error;
    expect(error('unknown')).toMatchObject({ code: 'CONFIG_INVALID' });
    expect(error('unknown')?.message).toContain('(fixture)');
    expect(error('unknown')?.message).toContain('rout');
    expect(error('type')?.message).toContain('envelope.test');
    expect(error('secret')?.message).toContain('partners.from.attributes.apiToken');
    // The valid case ran: it produced a document, which differs from no expected file.
    expect(byId(report, 'ok').diff).toBe(
      ['@@ documents @@', '-0', '+1', '@@ document 1 @@', '+json/acme_order_v1'].join('\n'),
    );
  });
});

describe('WP-205 expected outcomes', () => {
  const OUTCOMES = `if (ctx.route.code === 'SKIP') ctx.skip('not for this route');
if (ctx.route.code === 'FAIL') ctx.fail('NO_ORDER_QTY', 'line 2 has no ordered quantity');
return ctx.newDoc();`;
  const mapping = { source: mappingSource(OUTCOMES), from: ORDERS, to: ACME };
  const fixture = (route: string, expect?: object) => ({
    route: { code: route },
    ...(expect === undefined ? {} : { expect }),
  });

  it('REQ-SCR-011 Q-227 AC6 skip and fail cases pass when the mapping skips or fails that way, and fail otherwise', async () => {
    const report = await run({
      mapping,
      cases: [
        testCase('skip-ok', { ctxFixture: fixture('SKIP', { outcome: 'skip' }) }),
        testCase('skip-missed', { ctxFixture: fixture('OK', { outcome: 'skip' }) }),
        testCase('fail-ok', {
          ctxFixture: fixture('FAIL', { outcome: 'fail', code: 'NO_ORDER_QTY' }),
        }),
        testCase('fail-any', { ctxFixture: fixture('FAIL', { outcome: 'fail' }) }),
        testCase('fail-code', {
          ctxFixture: fixture('FAIL', { outcome: 'fail', code: 'OTHER' }),
        }),
        testCase('fail-skipped', { ctxFixture: fixture('SKIP', { outcome: 'fail' }) }),
        testCase('ok-failed', { ctxFixture: fixture('FAIL') }),
        testCase('ok-skipped', { ctxFixture: fixture('SKIP') }),
        testCase('with-file', {
          ctxFixture: fixture('SKIP', { outcome: 'skip' }),
          expected: bytes('{}'),
        }),
      ],
    });
    const result = Object.fromEntries(report.cases.map((c) => [c.id, c]));
    expect(Object.entries(result).map(([id, c]) => [id, c.passed])).toEqual([
      ['skip-ok', true],
      ['skip-missed', false],
      ['fail-ok', true],
      ['fail-any', true],
      ['fail-code', false],
      ['fail-skipped', false],
      ['ok-failed', false],
      ['ok-skipped', false],
      ['with-file', false],
    ]);
    expect(result['skip-missed']?.diff).toBe('@@ outcome @@\n-skip\n+ok');
    expect(result['fail-code']?.diff).toBe(
      '@@ outcome @@\n-fail OTHER\n+fail NO_ORDER_QTY: line 2 has no ordered quantity',
    );
    expect(result['fail-skipped']?.diff).toBe('@@ outcome @@\n-fail\n+skip: not for this route');
    expect(result['ok-failed']?.diff).toBe(
      '@@ outcome @@\n-ok\n+fail NO_ORDER_QTY: line 2 has no ordered quantity',
    );
    expect(result['ok-skipped']?.diff).toBe('@@ outcome @@\n-ok\n+skip: not for this route');
    expect(result['with-file']?.error).toMatchObject({ code: 'CONFIG_INVALID' });
    expect(result['with-file']?.error?.message).toContain('no expected file');
  });

  it('Q-238 AC6 an error outcome is a ScriptError even when the case expects a fail', async () => {
    const report = await run({
      mapping: {
        source: mappingSource("inn.require('BGM', '9999');\nreturn ctx.newDoc();"),
        from: ORDERS,
        to: ACME,
      },
      cases: [testCase('missing', { ctxFixture: { expect: { outcome: 'fail' } } })],
    });
    expect(byId(report, 'missing')).toMatchObject({
      passed: false,
      diff: null,
      error: { code: 'FIELD_MISSING', file: 'mapping.ts' },
    });
  });
});

describe('WP-205 several output documents', () => {
  const TWO = `const make = (po: string) => {
  const doc = ctx.newDoc();
  doc.set('header', { orderNumber: po, orderDate: '2026-12-21' });
  doc.add('lines').add('line', { lineNumber: '1', item: 'X', quantity: '1' });
  return doc;
};
ctx.emit(make('B'));
return make('A');`;
  const mapping = { source: mappingSource(TWO), from: ORDERS, to: ACME };
  const doc = (po: string) =>
    `{"header":{"orderNumber":"${po}","orderDate":"2026-12-21"},"lines":[{"lineNumber":1,"item":"X","quantity":1}]}`;

  it('Q-227 AC7 outputs then emitted documents pass against an expected file holding both in order', async () => {
    const report = await run({
      mapping,
      cases: [
        testCase('in-order', { expected: bytes(`\uFEFF[ ${doc('A')} ,\n ${doc('B')} ]\n`) }),
        testCase('swapped', { expected: bytes(`[${doc('B')},${doc('A')}]`) }),
        testCase('one', { expected: bytes(doc('A')) }),
      ],
    });
    expect(byId(report, 'in-order')).toMatchObject({ passed: true, diff: null });
    expect(Array.isArray(byId(report, 'in-order').output)).toBe(true);
    expect(byId(report, 'swapped').passed).toBe(false);
    expect(byId(report, 'swapped').diff).toBe(
      [
        '@@ document 1 header[1] orderNumber @@',
        '-B',
        '+A',
        '@@ document 2 header[1] orderNumber @@',
        '-A',
        '+B',
      ].join('\n'),
    );
    expect(byId(report, 'one').diff).toBe(
      ['@@ documents @@', '-1', '+2', '@@ document 2 @@', '+json/acme_order_v1'].join('\n'),
    );
  });

  it('Q-227 AC7 an expected file that does not parse with the to grammar fails with its issues', async () => {
    const report = await run({
      mapping,
      cases: [testCase('bad', { expected: bytes('{"header": ') })],
    });
    expect(byId(report, 'bad').passed).toBe(false);
    expect(byId(report, 'bad').diff).toMatch(/^@@ expected: parse issues @@\n!PARSE_SYNTAX error/);
  });
});

describe('WP-205 input parse issues', () => {
  it('REQ-GRM-004 AC8 an input that does not parse fails its case with code, node path and position in the diff', async () => {
    const outOfOrder = Buffer.from(ORDERS_INPUT)
      .toString('latin1')
      .replace(
        "BGM+220+PO-7001+9'DTM+137:20261221:102'",
        "DTM+137:20261221:102'BGM+220+PO-7001+9'",
      );
    const runtime = countingRuntime();
    const report = await run({
      runtime,
      cases: [
        testCase('syntax', {
          input: bytes("UNB+UNOC:3+A:ZZ+B:ZZ+261221:0930+X'UNH+1+ORDERS:D:96A:UN'BGM+220+"),
        }),
        testCase('structure', { input: bytes(outOfOrder) }),
        testCase('valid'),
      ],
    });
    const syntax = byId(report, 'syntax');
    expect(syntax).toMatchObject({ passed: false, error: null, output: null });
    expect(syntax.diff).toMatch(/^@@ input: parse issues @@\n!/);
    expect(syntax.diff).toMatch(/!(PARSE_SYNTAX|ENVELOPE_INVALID) error/);
    const structure = byId(report, 'structure').diff as string;
    expect(structure).toContain(
      '!PARSE_STRUCTURE error at BGM[1] line 4 byte 102: Record BGM is out of order',
    );
    // A run needs a parsed input: the third case is the only one that reached the sandbox.
    expect(runtime.opened).toBe(1);
  });

  it('REQ-GRM-004 AC8 an input holding several documents fails: a case runs one', async () => {
    const report = await run({
      cases: [
        testCase('three', {
          input: THREE_ORDERS_INPUT,
        }),
      ],
    });
    expect(byId(report, 'three').diff).toBe(
      '@@ input: parse issues @@\n!the input holds 3 documents; a case runs one',
    );
  });

  it('REQ-GRM-004 AC8 field rules of the from grammar are checked', async () => {
    const long = Buffer.from(ORDERS_INPUT).toString('latin1').replace('PO-7001', 'P'.repeat(40));
    const report = await run({ cases: [testCase('long', { input: bytes(long) })] });
    expect(byId(report, 'long').diff).toMatch(
      /!FIELD_INVALID error at BGM\[1\] 1004 line 3 byte 81: .* longer than/,
    );
  });
});

describe('WP-205 determinism', () => {
  it('REQ-SCR-009 AC9 the same report run twice gives byte-identical JSON', async () => {
    const folder = loadFolder('orders-bench');
    const a = JSON.stringify(await run(folder));
    const b = JSON.stringify(await run(folder));
    expect(b).toBe(a);
  });
});

describe('WP-205 options', () => {
  it('REQ-CON-003 invalid options throw CONFIG_INVALID naming the fields', async () => {
    const error = await runMappingTests({
      mapping: { source: 1, from: ORDERS, to: { editype: 'pdf', messageType: '' } },
      cases: [{ id: '', name: 'x', input: 'abc', expected: null, ctxFixture: {} }],
      grammars: SAMPLE_GRAMMARS,
      runtime: {},
    } as never).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SpurError);
    expect((error as SpurError).code).toBe('CONFIG_INVALID');
    expect((error as SpurError).message).toContain('mapping.source');
    expect((error as SpurError).message).toContain('mapping.to.editype');
    expect((error as SpurError).message).toContain('cases.0.input');
    expect((error as SpurError).message).toContain('runtime');
  });

  it('REQ-SCR-011 a grammar the source does not hold throws GRAMMAR_INVALID and opens no session', async () => {
    const runtime = countingRuntime();
    const error = await run({
      runtime,
      mapping: {
        source: mappingSource('return ctx.newDoc();'),
        from: ORDERS,
        to: { editype: 'json', messageType: 'nope' },
      },
      cases: [testCase('a')],
    }).catch((e: unknown) => e);
    expect((error as SpurError).code).toBe('GRAMMAR_INVALID');
    expect(runtime.opened).toBe(0);
  });

  it('REQ-SCR-011 a report with no cases opens no session', async () => {
    const runtime = countingRuntime();
    const report = await run({ runtime, cases: [] });
    expect(report).toEqual({ passed: 0, failed: 0, cases: [], compileErrors: [], warnings: [] });
    expect(runtime.opened).toBe(0);
  });
});

describe('WP-205 input code lists', () => {
  // The sample ORDERS grammar sets `codes: warn`; this copy makes code issues errors, so the
  // SPEC-Q-242 filter is seen to drop only lists the fixture does not supply.
  const sample = SAMPLE_GRAMMARS('edifact', 'ORDERS_D96A');
  if (sample === undefined) throw new Error('no ORDERS sample');
  const strict = {
    ...sample,
    messageType: 'ORDERS_STRICT',
    syntax: { ...sample.syntax, strictness: { ...sample.syntax?.strictness, codes: 'error' } },
  } as typeof sample;
  const grammars = grammarSource([
    strict,
    SAMPLE_GRAMMARS('json', 'acme_order_v1') as typeof sample,
  ]);
  const mapping = {
    source: mappingSource("ctx.skip('checked');"),
    from: { editype: 'edifact' as const, messageType: 'ORDERS_STRICT' },
    to: ACME,
  };
  const skip = { outcome: 'skip' };

  it('SPEC-Q-242 AC8 a code list the fixture does not supply is not checked', async () => {
    const report = await run({
      mapping,
      grammars,
      cases: [testCase('no-lists', { ctxFixture: { expect: skip } })],
    });
    expect(byId(report, 'no-lists')).toMatchObject({ passed: true, diff: null, error: null });
  });

  it('SPEC-Q-242 AC8 a supplied code list without the value fails the case with the code issue', async () => {
    const list = (codes: string[]) => ({
      columns: ['name'],
      entries: Object.fromEntries(codes.map((c) => [c, { name: c }])),
    });
    const report = await run({
      mapping,
      grammars,
      cases: [
        testCase('bad-code', {
          ctxFixture: { expect: skip, codeLists: { edifact_1001: list(['105', '221']) } },
        }),
        testCase('good-code', {
          ctxFixture: { expect: skip, codeLists: { edifact_1001: list(['220']) } },
        }),
      ],
    });
    const bad = byId(report, 'bad-code');
    expect(bad.passed).toBe(false);
    expect(bad.diff).toMatch(
      /^@@ input: parse issues @@\n!\w+ error at BGM\[1\] C002\.1001 line 3/,
    );
    expect(bad.diff?.split('\n')).toHaveLength(2);
    expect(byId(report, 'good-code')).toMatchObject({ passed: true, diff: null });
  });
});

describe('WP-205 session lifecycle', () => {
  const KILLERS = `const mode = ctx.route.code;
if (mode === 'LOOP') {
  while (true) {}
}
if (mode === 'DEEP') {
  const down = (n: number): number => down(n + 1) + 1;
  down(0);
}
if (mode === 'OOM') {
  // Few large allocations reach the limit at once, as in the ScriptRuntime contract test.
  const keep: Uint8Array[] = [];
  for (;;) keep.push(new Uint8Array(4 * 1024 * 1024));
}
ctx.skip('still running');`;
  const route = (code: string) => ({ route: { code }, expect: { outcome: 'skip' } });

  const killed = async (limits: object, cases: Array<[string, string]>) => {
    const runtime = countingRuntime();
    const report = await run({
      runtime,
      limits: { ...TEST_BENCH_DEFAULT_LIMITS, ...limits },
      mapping: { source: mappingSource(KILLERS), from: ORDERS, to: ACME },
      cases: cases.map(([id, code]) => testCase(id, { ctxFixture: route(code) })),
    });
    expect(runtime.opened).toBe(1);
    expect(runtime.closed).toBe(1);
    return report.cases.map((c) => [c.id, c.passed, c.error?.code ?? null]);
  };

  it('REQ-SCR-003 WP-529 cases after a timeout and a stack overflow still run on the same session', async () => {
    const results = await killed({ cpuMillis: 1_000 }, [
      ['1-loop', 'LOOP'],
      ['2-after-loop', 'OK'],
      ['3-deep', 'DEEP'],
      ['4-after-deep', 'OK'],
    ]);
    expect(results).toEqual([
      ['1-loop', false, 'MAPPING_TIMEOUT'],
      ['2-after-loop', true, null],
      ['3-deep', false, 'MAPPING_MEMORY'],
      ['4-after-deep', true, null],
    ]);
  });

  it('REQ-SCR-003 WP-529 cases after running out of memory still run on the same session', async () => {
    // A generous CPU budget keeps a loaded machine from turning the breach into a timeout, as in
    // the ScriptRuntime contract test.
    const results = await killed({ cpuMillis: 120_000, memoryBytes: 16 * 1024 * 1024 }, [
      ['1-oom', 'OOM'],
      ['2-after-oom', 'OK'],
    ]);
    expect(results).toEqual([
      ['1-oom', false, 'MAPPING_MEMORY'],
      ['2-after-oom', true, null],
    ]);
  });

  it('REQ-SCR-011 a run that rejects is that case error, later cases run, and the session is closed', async () => {
    const inner = createQuickJsRuntime();
    let calls = 0;
    let closed = 0;
    const runtime: ScriptRuntime = {
      async open(limits) {
        const session = await inner.open(limits);
        return {
          run(bundle, input, host) {
            calls += 1;
            if (calls === 1) return Promise.reject(new SpurError('INTERNAL', 'worker lost'));
            if (calls === 2) return Promise.reject(new Error('socket closed'));
            if (calls === 3) return Promise.reject('odd');
            return session.run(bundle, input, host);
          },
          async close() {
            closed += 1;
            await session.close();
          },
        };
      },
    };
    const report = await run({
      runtime,
      cases: ['a', 'b', 'c', 'd'].map((id) => testCase(id)),
    });
    expect(report.cases.map((c) => c.error)).toEqual([
      { code: 'INTERNAL', message: 'worker lost' },
      { code: 'INTERNAL', message: 'The sandbox failed: socket closed' },
      { code: 'INTERNAL', message: 'The sandbox failed: odd' },
      null,
    ]);
    expect(byId(report, 'd').output).not.toBeNull();
    expect(closed).toBe(1);
  });

  it('REQ-SCR-011 the session is closed when the report itself fails', async () => {
    let closed = 0;
    const runtime: ScriptRuntime = {
      async open() {
        return {
          run: () => Promise.reject(new Error('never')),
          async close() {
            closed += 1;
            throw new SpurError('INTERNAL', 'close failed');
          },
        };
      },
    };
    const error = await run({ runtime, cases: [testCase('a')] }).catch((e: unknown) => e);
    expect((error as SpurError).message).toBe('close failed');
    expect(closed).toBe(1);
  });
});

describe('WP-202b side-effect items in the test bench', () => {
  // 101 state keys: one more side-effect item than one document can commit (Q-271).
  const mapping = {
    source: mappingSource(
      "for (let i = 0; i < 101; i++) ctx.state.set('ns', 'k' + i, i);\nreturn ctx.newDoc();",
    ),
    from: ORDERS,
    to: ACME,
  };

  it('REQ-SCR-011 Q-271 AC4 a case whose mapping makes 101 items reports error MAPPING_LIMIT', async () => {
    // SPEC-Q-310: a case cannot expect an error outcome (Q-227 `expect` holds ok, skip or fail),
    // so whatever the case expects, it fails with the error, as Q-238 AC6 has it for fail.
    const report = await run({
      mapping,
      cases: [
        testCase('expects-ok'),
        testCase('expects-fail', { ctxFixture: { expect: { outcome: 'fail' } } }),
      ],
    });
    expect(report).toMatchObject({ passed: 0, failed: 2 });
    for (const id of ['expects-ok', 'expects-fail']) {
      expect(byId(report, id)).toMatchObject({
        passed: false,
        diff: null,
        output: null,
        error: {
          code: 'MAPPING_LIMIT',
          message:
            "The mapping's counters and state writes need more than 100 items; one document can commit 100",
          file: 'mapping.ts',
          line: 7,
        },
      });
    }
  });

  it('REQ-SCR-011 Q-271 AC4 the same mapping at 100 items runs without an error or an outcome diff', async () => {
    const report = await run({
      mapping: { ...mapping, source: mapping.source.replace('i < 101', 'i < 100') },
      cases: [testCase('a')],
    });
    expect(byId(report, 'a')).toMatchObject({ error: null });
    expect(byId(report, 'a').diff).not.toMatch(/outcome/);
  });
});
