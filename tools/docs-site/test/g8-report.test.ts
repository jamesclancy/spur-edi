// WP-911 deliverables 1, 3 and 4: the G8 report template maps every Gate G8 item (section 17) to
// tests or runbook steps that exist, its accuracy review lists every guide page, and the G8
// runbook states how the timed tutorial starts, stops and what is recorded. The evidence format is
// the G7 one (WP-838), so the same helpers read it.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  evidenceProblems,
  h3Sections,
  repoReader,
  STEP_FIELDS,
} from '../../repo-checks/src/g7-evidence-check.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const G8_REPORT = 'specs/gates/G8-report.md';
const G8_RUNBOOK = 'docs/runbooks/g8-verification.md';
const read = repoReader(REPO);
const report = readFileSync(join(REPO, G8_REPORT), 'utf8');
const runbook = readFileSync(join(REPO, G8_RUNBOOK), 'utf8');

const G8_ITEMS = [1, 2, 3, 4, 5, 6, 7, 8, 9];
const EVIDENCE = /`([^`]+)` › "([^"]+)"/g;
const STEP_REF = /\bG8-(\d{2})\b/g;
/** Fields the timed tutorial step states (AC4). */
const TIMING_FIELDS = ['Stack state', 'Start', 'Stop', 'Record'];

/** Runbook steps: `### G8-nn title` to its title and body. */
function runbookSteps(text: string): Map<string, string> {
  const steps = new Map<string, string>();
  for (const [title, body] of h3Sections(text)) {
    const id = /^(G8-\d{2}) /.exec(title)?.[1];
    if (id !== undefined) steps.set(id, `${title}\n${body}`);
  }
  return steps;
}

/** Problems with the report's items: each cites a test or an existing runbook step. */
function itemProblems(text: string, runbookText: string): string[] {
  const problems: string[] = [];
  const steps = runbookSteps(runbookText);
  const items = new Map<number, string>();
  for (const [title, body] of h3Sections(text)) {
    const n = /^Item (\d)\b/.exec(title)?.[1];
    if (n !== undefined) items.set(Number(n), body);
  }
  for (const n of G8_ITEMS) {
    const body = items.get(n);
    if (body === undefined) {
      problems.push(`no "### Item ${n}" section`);
      continue;
    }
    const refs = [...body.matchAll(STEP_REF)].map((m) => `G8-${m[1]}`);
    if (body.match(EVIDENCE) === null && refs.length === 0)
      problems.push(`item ${n} cites no test and no runbook step`);
    for (const ref of refs)
      if (!steps.has(ref)) problems.push(`item ${n} cites ${ref}, not in the runbook`);
    if (!/^- \*\*Result\*\*:/m.test(body)) problems.push(`item ${n} has no Result field`);
  }
  return problems;
}

/** The accuracy review table: page to its claims, evidence and contradictions cells. */
function reviewRows(text: string): Map<string, string[]> {
  const section = text.split(/^## Accuracy review$/m)[1]?.split(/^## /m)[0] ?? '';
  const rows = new Map<string, string[]>();
  for (const line of section.split('\n')) {
    const page = /^\| `([^`]+\.md)` \|/.exec(line)?.[1];
    if (page === undefined) continue;
    rows.set(
      page,
      line
        .split('|')
        .slice(2, -1)
        .map((c) => c.trim()),
    );
  }
  return rows;
}

const nav = parse(readFileSync(join(REPO, 'docs/guide/nav.yaml'), 'utf8')) as {
  home: string;
  sections: { pages: string[] }[];
};
const guidePages = [nav.home, ...nav.sections.flatMap((s) => s.pages)];

describe('WP-911 AC1 every G8 item maps to named tests or runbook steps', () => {
  it('WP-911 AC1 section 17 G8 items 1 to 9 each cite a test or a runbook step, with a Result field', () => {
    expect(itemProblems(report, runbook)).toEqual([]);
  });

  it('WP-911 AC1 every cited test exists under its title and is not skipped', () => {
    expect(report.match(EVIDENCE)?.length ?? 0).toBeGreaterThan(40);
    expect(evidenceProblems(G8_REPORT, report, read)).toEqual([]);
  });

  it('WP-911 AC1 every runbook step has a command, an owner, an expected result and evidence', () => {
    const steps = runbookSteps(runbook);
    expect(steps.size).toBeGreaterThan(0);
    const missing = [...steps].flatMap(([id, body]) =>
      STEP_FIELDS.filter((f) => !body.includes(`- **${f}**:`)).map((f) => `${id} has no ${f}`),
    );
    expect(missing).toEqual([]);
  });

  it('WP-911 AC1 the check refuses a missing item, a missing step and a renamed test', () => {
    const broken = report
      .replace(/^### Item 9:/m, '### Item nine:')
      .replace('G8-06', 'G8-99')
      .replace(/› "WP-901 AC1 renders every page in nav.yaml with no problems"/, '› "gone"');
    expect(itemProblems(broken, runbook)).toEqual(
      expect.arrayContaining(['no "### Item 9" section', 'item 6 cites G8-99, not in the runbook']),
    );
    expect(evidenceProblems(G8_REPORT, broken, read)).toEqual([
      `${G8_REPORT}: "gone" is not in tools/docs-site/test/site.test.ts`,
    ]);
    expect(itemProblems('### Item 1: x\n\nNothing.\n', runbook)).toEqual(
      expect.arrayContaining([
        'item 1 cites no test and no runbook step',
        'item 1 has no Result field',
      ]),
    );
  });
});

describe('WP-911 AC2 the accuracy review lists every guide page', () => {
  const rows = reviewRows(report);

  it('WP-911 AC2 every page of nav.yaml and the home page has a row, and no row names another page', () => {
    expect([...rows.keys()].sort()).toEqual([...guidePages].sort());
  });

  it('WP-911 AC2 each row names its claims and the test or code behind them', () => {
    const empty = [...rows].filter(
      ([, cells]) => cells.length !== 3 || cells.some((c) => c === ''),
    );
    expect(empty.map(([page]) => page)).toEqual([]);
    const unbacked = [...rows].filter(([, [, evidence = '']]) => !/`[^`]+`/.test(evidence));
    expect(unbacked.map(([page]) => page)).toEqual([]);
  });

  it('WP-911 AC2 each contradiction is fixed or recorded', () => {
    const open = [...rows].filter(
      ([, cells]) => !/^(?:None|Fixed|Recorded)\b/.test(cells[2] ?? ''),
    );
    expect(open.map(([page]) => page)).toEqual([]);
    for (const [page, cells] of rows) {
      const recorded = /^Recorded\b.*P9 backlog "([^"]+)"/.exec(cells[2] ?? '')?.[1];
      if (/^Recorded\b/.test(cells[2] ?? '')) {
        expect(recorded, page).toBeDefined();
        const backlog = readFileSync(join(REPO, 'specs/backlog/P9.md'), 'utf8');
        expect(
          backlog.includes(`- **${recorded}.**`) || backlog.includes(`- **${recorded}**`),
          page,
        ).toBe(true);
      }
    }
  });
});

describe('WP-911 AC4 the timed tutorial step', () => {
  const steps = runbookSteps(runbook);
  const timing = [...steps.values()].find((body) =>
    /^G8-\d{2} Time\b/.test(body.split('\n')[0] ?? ''),
  );

  it('WP-911 AC4 G8 item 6 the runbook states the stack state, start and stop points and the record', () => {
    expect(timing).toBeDefined();
    for (const field of TIMING_FIELDS) expect(timing).toContain(`- **${field}**:`);
    expect(timing).toContain('pnpm stack:health');
    expect(timing).toContain('getting-started');
    expect(timing).toMatch(/15 minutes/);
  });

  it('WP-911 AC4 the report cites the timing step for item 6', () => {
    const item6 = [...h3Sections(report)].find(([t]) => t.startsWith('Item 6'))?.[1] ?? '';
    const id = [...steps].find(([, body]) => body === timing)?.[0];
    expect(id).toBeDefined();
    expect(item6).toContain(id ?? '?');
  });
});
