import { describe, expect, it } from 'vitest';
import { readRepoFile } from './helpers.ts';

// The report is a deliverable with acceptance criteria (WP-710 AC2, AC3), so its shape is tested.

const REPORT = readRepoFile('docs/spikes/visual-mapping.md');

/** Every SDK construct of section 10's SDK contract, plus the module-level constructs. */
const SECTION_10_CONSTRUCTS = [
  'defineMapping',
  'from / to',
  'map return',
  'Doc.editype',
  'Doc.messageType',
  'Doc.one',
  'Doc.all',
  'Doc.count',
  'Doc.value',
  'Doc.require',
  'Doc.decimal',
  'Doc.add',
  'Doc.set',
  'Doc.remove',
  'DocNode.rec',
  'DocNode.get',
  'DocNode.set',
  'DocNode.one',
  'DocNode.all',
  'DocNode.add',
  'DocNode.remove',
  'ctx.route',
  'ctx.partners',
  'ctx.envelope',
  'ctx.newDoc',
  'ctx.emit',
  'ctx.chain',
  'ctx.setBusinessRef',
  'ctx.codes.lookup',
  'ctx.codes.reverse',
  'ctx.codes.require',
  'ctx.counters.next',
  'ctx.state.get',
  'ctx.state.set',
  'ctx.state.delete',
  'ctx.log.info',
  'ctx.log.warn',
  'ctx.now',
  'ctx.fmt.date',
  'ctx.fmt.decimal',
  'ctx.fmt.pad',
  'ctx.skip',
  'ctx.fail',
  'defineHook',
  'MessageTypes',
  '@lib/*',
  'for…of',
  'if',
  'const / let',
  'expressions',
  'helper functions',
];

const CLASSES = ['representable', 'partly representable', 'code-only'];

function coverageRows(): Map<string, { cls: string; reason: string }> {
  const rows = new Map<string, { cls: string; reason: string }>();
  const section = REPORT.slice(REPORT.indexOf('## 2. Construct coverage'));
  const table = section.slice(0, section.indexOf('\n## ', 1));
  for (const line of table.split('\n')) {
    const m = /^\| `([^`]+)` \| ([^|]+) \| (.+) \|$/.exec(line);
    if (m)
      rows.set(m[1] as string, { cls: (m[2] as string).trim(), reason: (m[3] as string).trim() });
  }
  return rows;
}

describe('WP-710 report', () => {
  it('WP-710 AC2 the coverage table lists every section 10 SDK construct with a class and a reason', () => {
    const rows = coverageRows();
    const missing = SECTION_10_CONSTRUCTS.filter((c) => !rows.has(c));
    expect(missing).toEqual([]);
    for (const [construct, { cls, reason }] of rows) {
      expect(CLASSES, construct).toContain(cls);
      expect(reason.length, construct).toBeGreaterThan(20);
    }
  });

  it('WP-710 AC3 the report estimates a v1.2 visual mapper in work packages', () => {
    expect(REPORT).toMatch(/^## Estimate/m);
    expect(REPORT).toMatch(/\| Total \| \*\*\d+ work packages\*\*/);
  });

  it('WP-710 AC3 the report names the frozen contracts a v1.2 visual mapper would change', () => {
    expect(REPORT).toMatch(/^## Frozen contracts/m);
    for (const contract of [
      'packages/mapping-sdk/index.d.ts',
      'apps/api/schema.graphql',
      'packages/db/schema',
    ]) {
      expect(REPORT).toContain(contract);
    }
  });

  it('WP-710 Q-747 the report answers the four questions and recommends', () => {
    for (const heading of [
      '## 1. Round trip',
      '## 2. Construct coverage',
      '## 3. Grammar structure and documentation',
      '## Recommendation',
    ]) {
      expect(REPORT).toContain(heading);
    }
  });
});
