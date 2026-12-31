import { describe, expect, it } from 'vitest';
import {
  checkG7Evidence,
  evidenceProblems,
  findings,
  G7_REPORT,
  G7_RUNBOOK,
  P8_BACKLOG,
  P8_REVIEW,
  REVIEW_SUBJECTS,
  repoReader,
  reportProblems,
  reviewProblems,
  runbookProblems,
} from '../src/g7-evidence-check.ts';
import { repoRoot } from './helpers.ts';

const files: Record<string, string> = {
  'a.test.ts': "it('REQ-SEC-015 holds', () => {});\nit.skip('REQ-SEC-014 parked', () => {});\n",
  'b.test.ts': "it.only('focused', () => {});\nit('REQ-MCP-004 checked', () => {});\n",
  'c.test.ts': "it.todo(\n  'REQ-SEC-017 later',\n);\n",
  'd.test.ts': [
    "// it('REQ-SEC-016 only in a comment', () => {});",
    "/* test('REQ-SEC-018 in a block comment', () => {}); */",
    "it('REQ-SEC-019 a longer title', () => {});",
    "describe('REQ-MCP-002 refused tokens', () => {",
    "  const cases = [['the wrong issuer', 'issuer']];",
    "  for (const [name] of cases) it('refuses each token', () => { void name; });",
    '});',
    "describe('later block', () => {",
    "  it('mentions the wrong audience', () => {});",
    '});',
  ].join('\n'),
};
const lookup = (path: string) => files[path];

const step = (id: string, title: string, extra = '') =>
  `### ${id} ${title}\n\n- **Command**: x\n- **Who**: operator\n- **Expected**: y\n- **Evidence**: z\n${extra}`;
const p95Fields =
  '- **Sample size**: 500\n- **Document**: 100 KB\n- **Environment**: staging\n- **Computation**: nearest rank\n';
const goodRunbook = `# G7\n\n## Steps\n\n${step('G7-01', 'Holdout')}\n${step('G7-02', 'Synchronous translate p95', p95Fields)}`;

const item = (n: number, body: string) => `### Item ${n}: x\n\n${body}\n- **Result**:\n`;
const goodReport = [1, 2, 3, 4, 5, 6, 7]
  .map((n) => item(n, n === 7 ? 'Runbook step G7-02.' : '`a.test.ts` › "REQ-SEC-015 holds"'))
  .join('\n');

const subjects = REVIEW_SUBJECTS.map((s) => `### ${s}\n\nreviewed\n`).join('\n');
const backlog = '## Follow-ups\n\n- **A tracked item.** Text.\n';
const row = (id: string, severity: string, status: string) =>
  `| ${id} | ${severity} | area | finding | ${status} |`;

describe('g7-evidence-check: evidence items', () => {
  it('WP-838 AC1 deliverable 4 passes a cited test that exists and runs', () => {
    expect(evidenceProblems('doc', '`a.test.ts` › "REQ-SEC-015 holds"', lookup)).toEqual([]);
  });

  it('WP-838 AC1 deliverable 4 fails a missing file, a renamed test, a skipped or todo test and a file with .only', () => {
    const text = [
      '`gone.test.ts` › "x"',
      '`a.test.ts` › "REQ-SEC-015 renamed"',
      '`a.test.ts` › "REQ-SEC-014 parked"',
      '`c.test.ts` › "REQ-SEC-017 later"',
      '`b.test.ts` › "REQ-MCP-004 checked"',
    ].join('\n');
    expect(evidenceProblems('doc', text, lookup)).toEqual([
      'doc: gone.test.ts does not exist',
      'doc: "REQ-SEC-015 renamed" is not in a.test.ts',
      'doc: "REQ-SEC-014 parked" in a.test.ts is skipped',
      'doc: "REQ-SEC-017 later" in c.test.ts is skipped',
      'doc: b.test.ts holds .only(, skipping other tests',
    ]);
  });
});

describe('g7-evidence-check: test declarations', () => {
  it('WP-838 deliverable 4 refuses a name found only in a comment or as a prefix of a longer title', () => {
    const text = [
      '`d.test.ts` › "REQ-SEC-016 only in a comment"',
      '`d.test.ts` › "REQ-SEC-018 in a block comment"',
      '`d.test.ts` › "REQ-SEC-019 a longer"',
      '`d.test.ts` › "REQ-SEC-019 a longer title"',
    ].join('\n');
    expect(evidenceProblems('doc', text, lookup)).toEqual([
      'doc: "REQ-SEC-016 only in a comment" is not in d.test.ts',
      'doc: "REQ-SEC-018 in a block comment" is not in d.test.ts',
      'doc: "REQ-SEC-019 a longer" is not in d.test.ts',
    ]);
  });

  it('WP-838 deliverable 4 accepts a table case inside its describe block and refuses one outside it', () => {
    const text = [
      '`d.test.ts` › "REQ-MCP-002 refused tokens" › "the wrong issuer"',
      '`d.test.ts` › "REQ-MCP-002 refused tokens" › "the wrong audience"',
    ].join('\n');
    expect(evidenceProblems('doc', text, lookup)).toEqual([
      'doc: case "the wrong audience" is not in "REQ-MCP-002 refused tokens" of d.test.ts',
    ]);
  });
});

describe('g7-evidence-check: runbook', () => {
  it('WP-838 AC4 passes steps with every field and a p95 step stating its method', () => {
    expect(runbookProblems(goodRunbook)).toEqual([]);
  });

  it('WP-838 AC4 fails a step without a field and a p95 step without its sample size, document, environment and computation', () => {
    const bad = `${step('G7-01', 'Holdout').replace('- **Who**: operator\n', '')}\n${step('G7-02', 'Synchronous translate p95')}`;
    expect(runbookProblems(bad)).toEqual([
      `${G7_RUNBOOK}: G7-01 has no Who`,
      `${G7_RUNBOOK}: G7-02 (p95) does not state Sample size`,
      `${G7_RUNBOOK}: G7-02 (p95) does not state Document`,
      `${G7_RUNBOOK}: G7-02 (p95) does not state Environment`,
      `${G7_RUNBOOK}: G7-02 (p95) does not state Computation`,
    ]);
    expect(runbookProblems(step('G7-01', 'Holdout'))).toEqual([
      `${G7_RUNBOOK}: no step whose title names the p95`,
    ]);
    expect(runbookProblems('# empty')).toContain(`${G7_RUNBOOK}: no G7-nn steps`);
  });
});

describe('g7-evidence-check: report template', () => {
  it('WP-838 AC1 passes a report whose seven items each cite tests or runbook steps and hold a result field', () => {
    expect(reportProblems(goodReport, goodRunbook, lookup)).toEqual([]);
  });

  it('WP-838 AC1 fails a missing item, an item citing nothing, an unknown runbook step and a missing result field', () => {
    const bad = [
      item(1, 'Nothing cited.'),
      item(2, 'Runbook step G7-09.'),
      '### Item 3: x\n\n`a.test.ts` › "REQ-SEC-015 holds"\n',
      ...[4, 5, 6, 7].map((n) => item(n, 'Runbook step G7-01.')),
    ]
      .filter((_, i) => i !== 5)
      .join('\n');
    expect(reportProblems(bad, goodRunbook, lookup)).toEqual([
      `${G7_REPORT}: item 1 cites no test and no runbook step`,
      `${G7_REPORT}: item 2 cites G7-09, not in the runbook`,
      `${G7_REPORT}: item 3 has no Result field`,
      `${G7_REPORT}: no "### Item 6" section`,
    ]);
  });
});

describe('g7-evidence-check: security review', () => {
  it('WP-838 AC2 AC3 passes a review covering every subject, with high fixed and medium tracked', () => {
    const text = [
      subjects,
      row('P8-F01', 'High', 'Fixed by WP-838b: `a.test.ts` › "REQ-SEC-015 holds"'),
      row('P8-F02', 'Medium', 'Tracked: P8 backlog "A tracked item"'),
      row('P8-F03', 'Low', 'Accepted'),
    ].join('\n');
    expect(reviewProblems(text, backlog, lookup)).toEqual([]);
    expect(findings(text).map((f) => f.severity)).toEqual(['high', 'medium', 'low']);
  });

  it('WP-838 AC2 AC3 fails a missing subject, an open high or critical finding, a fixed high citing no test, an untracked medium one and an unknown severity', () => {
    const text = [
      subjects.replace('### Hosted MCP', '### Something else'),
      row('P8-F01', 'Critical', 'Open'),
      row('P8-F02', 'High', 'Tracked: P8 backlog "A tracked item"'),
      row('P8-F03', 'Medium', 'Accepted'),
      row('P8-F04', 'Medium', 'Tracked: P8 backlog "Not there"'),
      row('P8-F05', 'Severe', 'Open'),
      row('P8-F06', 'High', 'Fixed in this PR'),
    ].join('\n');
    expect(reviewProblems(text, backlog, lookup)).toEqual([
      `${P8_REVIEW}: no "### Hosted MCP" section`,
      `${P8_REVIEW}: P8-F01 is critical and not fixed`,
      `${P8_REVIEW}: P8-F02 is high and not fixed`,
      `${P8_REVIEW}: P8-F03 is medium with no P8 backlog entry`,
      `${P8_REVIEW}: P8-F04 cites P8 backlog "Not there", not in ${P8_BACKLOG}`,
      `${P8_REVIEW}: P8-F05 has severity "severe"`,
      `${P8_REVIEW}: P8-F06 is high and fixed with no test cited`,
    ]);
  });

  it('WP-838 deliverable 4 reports every missing document', () => {
    expect(checkG7Evidence(() => undefined)).toEqual([
      `${G7_REPORT} does not exist`,
      `${P8_REVIEW} does not exist`,
      `${G7_RUNBOOK} does not exist`,
    ]);
  });
});

describe('g7-evidence-check: the repository', () => {
  it('section 17 G7 WP-838 AC1 AC2 AC3 AC4 the G7 report, P8 review and G7 runbook pass on the real repository', () => {
    expect(checkG7Evidence(repoReader(repoRoot))).toEqual([]);
  });
});
