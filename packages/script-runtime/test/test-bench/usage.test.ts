import { grammarSource, loadGrammar, parseGrammar } from '@spur/grammar';
import { describe, expect, it } from 'vitest';
import {
  type MappingTestCase,
  mappingTestReportSchema,
  type RunMappingTestsOptions,
  runMappingTests,
  USAGE_NOT_USED_READ,
  USAGE_READS_INCOMPLETE,
  USAGE_REQUIRED_NOT_SET,
} from '../../src/test-bench/index.ts';
import {
  notUsedRead,
  OutputUsage,
  requiredNotSet,
  sortWarnings,
} from '../../src/test-bench/usage.ts';
import {
  ACME,
  countingRuntime,
  loadFolder,
  mappingSource,
  ORDERS,
  ORDERS_INPUT,
  SAMPLE_GRAMMARS,
} from './helpers.ts';

// WP-205 part 2: section 14 usage warnings (AC11).

const run = (over: Partial<RunMappingTestsOptions> & Pick<RunMappingTestsOptions, 'cases'>) =>
  runMappingTests({
    mapping: { source: mappingSource('return ctx.newDoc();'), from: ORDERS, to: ACME },
    grammars: SAMPLE_GRAMMARS,
    runtime: countingRuntime(),
    ...over,
  });

const testCase = (id: string, over: Partial<MappingTestCase> = {}): MappingTestCase => ({
  id,
  name: id,
  input: ORDERS_INPUT,
  expected: null,
  ctxFixture: {},
  ...over,
});

const withBody = (body: string) => ({ source: mappingSource(body), from: ORDERS, to: ACME });

/** Sets every acme_order_v1 field marked `usage: required`, so only the reads can warn. */
const SET_REQUIRED = `const out = ctx.newDoc();
out.set('header', { orderNumber: 'PO-1' });`;

const REQUIRED_WARNING = {
  code: USAGE_REQUIRED_NOT_SET,
  severity: 'warning',
  message: 'The output field is marked usage: required, and the mapping never sets it',
  path: 'header',
  fieldAddr: 'orderNumber',
};
const notUsed = (path: string, fieldAddr: string) => ({
  code: USAGE_NOT_USED_READ,
  severity: 'warning',
  message: 'The input field is marked not-used, and the mapping reads it',
  path,
  fieldAddr,
});

describe('WP-205 usage warnings', () => {
  it('section-14 AC11 an unset usage: required output field and a read not-used input field give one warning each', async () => {
    const report = await run(loadFolder('orders-usage'));
    expect(report.cases.map((c) => [c.id, c.passed])).toEqual([['po-7001', true]]);
    expect(report.warnings).toEqual([notUsed('BGM', 'C002.1131'), REQUIRED_WARNING]);
    expect(mappingTestReportSchema.parse(report)).toEqual(report);
  });

  it('section-14 AC11 a mapping that does neither gets no warning', async () => {
    for (const name of ['orders-pass', 'orders-bench']) {
      const report = await run(loadFolder(name));
      expect(report.warnings, name).toEqual([]);
    }
  });

  it('section-14 AC11 warnings are the same on every run and every case adds to one list', async () => {
    const mapping = withBody(`${SET_REQUIRED}
if (inn.value('BGM', '1004') === 'PO-7001') inn.value('BGM', 'C002.3055');
inn.value('BGM', 'C002.1131');
return out;`);
    const cases = [testCase('b'), testCase('a')];
    const first = await run({ mapping, cases });
    const second = await run({ mapping, cases });
    expect(JSON.stringify(first)).toBe(JSON.stringify(second));
    expect(first.warnings).toEqual([notUsed('BGM', 'C002.1131'), notUsed('BGM', 'C002.3055')]);
  });

  it('section-14 AC11 a path filter reads its field, and a structure path has no indexes', async () => {
    const mapping = withBody(`${SET_REQUIRED}
inn.one('SG25[2]/LIN[1229=X]');
for (const sg of inn.all('SG25')) sg.one('LIN')?.get('1229');
inn.count('SG25/LIN[1229!=Y]');
return out;`);
    const report = await run({ mapping, cases: [testCase('c')] });
    expect(report.warnings).toEqual([notUsed('SG25/LIN', '1229')]);
  });

  it('section-14 AC11 reads count in cases that skip or fail, not in cases that throw', async () => {
    const skip = withBody(`inn.value('BGM', 'C002.1131'); ctx.skip('no');`);
    const skipped = await run({
      mapping: skip,
      cases: [testCase('s', { ctxFixture: { expect: { outcome: 'skip' } } })],
    });
    expect(skipped.cases[0]?.passed).toBe(true);
    expect(skipped.warnings).toEqual([notUsed('BGM', 'C002.1131')]);

    const thrown = withBody(`inn.value('BGM', 'C002.1131'); throw new Error('x');`);
    expect((await run({ mapping: thrown, cases: [testCase('t')] })).warnings).toEqual([]);
  });

  it('section-14 AC11 with no output document there is no required warning', async () => {
    const report = await run({ mapping: withBody('return null;'), cases: [testCase('n')] });
    expect(report.warnings).toEqual([]);
  });

  it('section-14 AC11 documents of another type do not count as setting the to fields', async () => {
    const mapping = withBody(`const other = ctx.newDoc({ editype: 'json', messageType: 'other' });
other.set('header', { orderNumber: 'PO-1' });
ctx.emit(other);
return ctx.newDoc();`);
    const report = await run({ mapping, cases: [testCase('o')] });
    expect(report.warnings).toEqual([REQUIRED_WARNING]);
  });

  it('section-14 AC11 a mapping reading more fields than tracking holds is told so', async () => {
    const mapping = withBody(`${SET_REQUIRED}
for (let i = 0; i < 4200; i++) inn.value('BGM', 'X' + i);
return out;`);
    const report = await run({ mapping, cases: [testCase('m')] });
    expect(report.warnings.map((w) => w.code)).toEqual([USAGE_READS_INCOMPLETE]);
    expect(report.warnings[0]).not.toHaveProperty('path');
  });

  it('section-14 AC11 a compile failure has no warnings', async () => {
    const report = await run({
      mapping: { source: 'export default {', from: ORDERS, to: ACME },
      cases: [testCase('x')],
    });
    expect(report.compileErrors).not.toEqual([]);
    expect(report.warnings).toEqual([]);
  });
});

// A grammar exercising each usage rule: groups, optional and mandatory records, composites.
const USAGE_GRAMMAR = parseGrammar(
  JSON.stringify({
    grammar: 1,
    editype: 'json',
    messageType: 'usage_demo',
    version: 1,
    extends: null,
    syntax: { charset: 'UTF-8' },
    structure: [
      { record: 'head', min: 1 },
      { record: 'note', usage: 'required' },
      { record: 'extra' },
      {
        group: 'items',
        max: 9,
        children: [{ record: 'item', min: 1 }],
      },
      { group: 'must', min: 1, children: [{ record: 'deep', min: 1 }] },
    ],
    records: {
      head: {
        fields: [
          { id: 'id', type: 'AN', usage: 'required' },
          {
            id: 'party',
            usage: 'required',
            composite: [
              { id: 'code', type: 'AN', usage: 'required' },
              { id: 'name', type: 'AN' },
            ],
          },
          {
            id: 'opt',
            composite: [
              { id: 'a', type: 'AN', usage: 'required' },
              { id: 'b', type: 'AN', usage: 'not-used' },
            ],
          },
          { id: 'old', type: 'AN', usage: 'not-used' },
          {
            id: 'gone',
            usage: 'not-used',
            composite: [{ id: 'x', type: 'AN' }],
          },
        ],
      },
      note: { fields: [{ id: 'text', type: 'AN', usage: 'required' }] },
      extra: { fields: [{ id: 'e', type: 'AN', usage: 'required' }] },
      item: { fields: [{ id: 'sku', type: 'AN', usage: 'required' }] },
      deep: { fields: [{ id: 'd', type: 'AN', usage: 'required' }] },
    },
  }),
  'json',
);
const DEMO = loadGrammar(
  { editype: 'json', messageType: 'usage_demo' },
  grammarSource([USAGE_GRAMMAR]),
).compiled;

const outputOf = (...trees: object[]) => {
  const out = new OutputUsage();
  for (const tree of trees) out.add({ rec: 'usage_demo', f: {}, ...tree });
  return out;
};
const required = (out: OutputUsage) =>
  sortWarnings(requiredNotSet(DEMO, out)).map((w) => `${w.path} ${w.fieldAddr}`);

describe('WP-205 usage rules (SPEC-Q-244)', () => {
  it('section-14 AC11 SPEC-Q-244 mandatory records count even when absent; optional ones only when produced', () => {
    expect(required(outputOf({}))).toEqual(['head id', 'head party', 'must/deep d', 'note text']);
    const produced = outputOf(
      { c: [{ rec: 'items', f: {}, c: [{ rec: 'item', f: {} }] }] },
      { c: [{ rec: 'extra', f: { e: '1' } }] },
    );
    expect(required(produced)).toContain('items/item sku');
    expect(required(produced)).not.toContain('extra e');
  });

  it('section-14 AC11 SPEC-Q-244 a required sub-field counts where its composite is set or required', () => {
    const out = outputOf({
      c: [
        { rec: 'head', f: { id: 'H', party: { name: 'N' }, opt: { b: 'B' } } },
        { rec: 'note', f: { text: 'T' } },
        { rec: 'must', f: {}, c: [{ rec: 'deep', f: { d: '1' } }] },
      ],
    });
    expect(required(out)).toEqual(['head opt.a', 'head party.code']);
    const repeated = outputOf({
      c: [
        { rec: 'head', f: { 'id[2]': 'H', party: { code: 'C' }, 'opt[2]': { a: 'A' } } },
        { rec: 'note', f: { text: ['T', 'U'] } },
        { rec: 'must', f: {}, c: [{ rec: 'deep', f: { d: '1' } }] },
      ],
    });
    expect(required(repeated)).toEqual([]);
  });

  it('section-14 AC11 SPEC-Q-244 not-used covers a marked field, a marked sub-field and the fields of a marked composite', () => {
    const warnings = notUsedRead(DEMO, [
      ['head', 'old'],
      ['head', 'opt.b'],
      ['head', 'gone.x'],
      ['head', 'gone'],
      ['head', 'opt.a'],
      ['head', 'id'],
      ['head', 'missing'],
      ['head', 'missing.sub'],
      ['items', 'sku'],
      ['unknown', 'old'],
    ]);
    expect(sortWarnings(warnings).map((w) => `${w.path} ${w.fieldAddr}`)).toEqual([
      'head gone',
      'head gone.x',
      'head old',
      'head opt.b',
    ]);
  });

  it('section-14 AC11 warnings sort by code, path and field, without duplicates', () => {
    const w = (code: string, path?: string, fieldAddr?: string) => ({
      code,
      severity: 'warning' as const,
      message: 'm',
      ...(path === undefined ? {} : { path }),
      ...(fieldAddr === undefined ? {} : { fieldAddr }),
    });
    const sorted = sortWarnings([
      w('B', 'p', 'f'),
      w('A', 'q', 'f'),
      w('A', 'p', 'g'),
      w('A', 'p', 'f'),
      w('A', 'p', 'f'),
      w('C'),
    ]);
    expect(sorted.map((x) => `${x.code} ${x.path ?? '-'} ${x.fieldAddr ?? '-'}`)).toEqual([
      'A p f',
      'A p g',
      'A q f',
      'B p f',
      'C - -',
    ]);
  });
});
