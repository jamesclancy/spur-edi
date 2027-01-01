// WP-1005 deliverables 1, 3 and 4: the G9 report template maps every Gate G9 item (section 17) to
// tests or runbook steps that exist, its review table lists every sentence of the landing page's
// claims register and every row of the role table with what it was checked against, the G9
// runbook covers the manual passes, and the clean-room scan passes over docs/landing. The evidence
// format is the G7 one (WP-838), as in the G8 report check (WP-911).
import { existsSync, readdirSync } from 'node:fs';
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
import { formatFinding, scanCleanRoom } from '../src/clean-room.ts';

const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const G9_REPORT = 'specs/gates/G9-report.md';
const G9_RUNBOOK = 'docs/runbooks/g9-verification.md';
const read = repoReader(REPO);
const readOr = (path: string) => read(path) ?? '';
const report = readOr(G9_REPORT);
const runbook = readOr(G9_RUNBOOK);

const G9_ITEMS = [1, 2, 3, 4, 5, 6];
const EVIDENCE = /`([^`]+)` › "([^"]+)"/g;
const STEP_REF = /\bG9-(\d{2})\b/g;

/** Runbook steps: `### G9-nn title` to its title and body. */
function runbookSteps(text: string): Map<string, string> {
  const steps = new Map<string, string>();
  for (const [title, body] of h3Sections(text)) {
    const id = /^(G9-\d{2}) /.exec(title)?.[1];
    if (id !== undefined) steps.set(id, `${title}\n${body}`);
  }
  return steps;
}

/** The report's `### Item n` sections. */
function items(text: string): Map<number, string> {
  const found = new Map<number, string>();
  for (const [title, body] of h3Sections(text)) {
    const n = /^Item (\d)\b/.exec(title)?.[1];
    if (n !== undefined) found.set(Number(n), body);
  }
  return found;
}

/** Problems with the report's items: each cites a test or an existing runbook step. */
function itemProblems(text: string, runbookText: string): string[] {
  const problems: string[] = [];
  const steps = runbookSteps(runbookText);
  const found = items(text);
  for (const n of G9_ITEMS) {
    const body = found.get(n);
    if (body === undefined) {
      problems.push(`no "### Item ${n}" section`);
      continue;
    }
    const refs = [...body.matchAll(STEP_REF)].map((m) => `G9-${m[1]}`);
    if (body.match(EVIDENCE) === null && refs.length === 0)
      problems.push(`item ${n} cites no test and no runbook step`);
    for (const ref of refs)
      if (!steps.has(ref)) problems.push(`item ${n} cites ${ref}, not in the runbook`);
    if (!/^- \*\*Result\*\*:/m.test(body)) problems.push(`item ${n} has no Result field`);
  }
  return problems;
}

/** The review table: row key (claim id or `table:<role>`) to its cells after the key. */
function reviewRows(text: string): Map<string, string[]> {
  const section = text.split(/^## Review table$/m)[1]?.split(/^## /m)[0] ?? '';
  const rows = new Map<string, string[]>();
  for (const line of section.split('\n')) {
    const key = /^\| `([^`]+)` \|/.exec(line)?.[1];
    if (key === undefined) continue;
    rows.set(
      key,
      line
        .split('|')
        .slice(2, -1)
        .map((c) => c.trim()),
    );
  }
  return rows;
}

const register = parse(readOr('docs/landing/claims.yaml')) as {
  claims: { id: string; text: string }[];
};
/** The role names of the landing role table, in order. */
const tableRoles = readOr('docs/landing/who-can-use-it.md')
  .split('\n')
  .filter((l) => /^\| [A-Z][a-z]+ \|/.test(l) && !l.startsWith('| Role |'))
  .map((l) => l.split('|')[1]?.trim() ?? '');
const expectedKeys = [...register.claims.map((c) => c.id), ...tableRoles.map((r) => `table:${r}`)];
const plain = (s: string) => s.replace(/\s+/g, ' ').trim();

describe('WP-1005 AC1 every G9 item maps to named tests or runbook steps', () => {
  it('WP-1005 AC1 section 17 G9 items 1 to 6 each cite a test or a runbook step, with a Result field', () => {
    expect(report).not.toBe('');
    expect(itemProblems(report, runbook)).toEqual([]);
  });

  it('WP-1005 AC1 every cited test exists under its title and is not skipped', () => {
    expect(report.match(EVIDENCE)?.length ?? 0).toBeGreaterThan(40);
    expect(evidenceProblems(G9_REPORT, report, read)).toEqual([]);
  });

  it('WP-1005 AC1 every runbook step has a command, an owner, an expected result and evidence', () => {
    const steps = runbookSteps(runbook);
    expect(steps.size).toBeGreaterThan(0);
    const missing = [...steps].flatMap(([id, body]) =>
      STEP_FIELDS.filter((f) => !body.includes(`- **${f}**:`)).map((f) => `${id} has no ${f}`),
    );
    expect(missing).toEqual([]);
  });

  it('WP-1005 AC1 the check refuses a missing item, a missing step and a renamed test', () => {
    const cited = /› "(REQ-WEB-018 AC1 [^"]+)"/.exec(report)?.[1] ?? '?';
    const broken = report
      .replace(/^### Item 6:/m, '### Item six:')
      .replace(/\bG9-05\b/, 'G9-99')
      .replace(`› "${cited}"`, '› "gone"');
    expect(itemProblems(broken, runbook)).toEqual(
      expect.arrayContaining(['no "### Item 6" section', 'item 3 cites G9-99, not in the runbook']),
    );
    expect(evidenceProblems(G9_REPORT, broken, read)).toEqual([
      `${G9_REPORT}: "gone" is not in tools/docs-site/test/landing.test.ts`,
    ]);
    expect(itemProblems('### Item 1: x\n\nNothing.\n', runbook)).toEqual(
      expect.arrayContaining([
        'item 1 cites no test and no runbook step',
        'item 1 has no Result field',
      ]),
    );
  });

  it('WP-1005 the template leaves every result to the spec owner: each Result field is empty', () => {
    const results = [...report.matchAll(/^- \*\*Result\*\*:(.*)$/gm)].map((m) => m[1] ?? '');
    expect(results.length).toBe(G9_ITEMS.length);
    if (/^Prepared by: \(station\)/m.test(report)) {
      expect(results.filter((r) => r.trim() !== '')).toEqual([]);
      expect(report).toMatch(/^## Recommendation: \(GO \/ NO-GO\)$/m);
      return;
    }
    // A gate-report run has filled the template in: each Result is a value, or waits on the spec owner.
    const filled = /^ (?:\*\*Met\*\*|\*\*Not met\*\*|Pending: needs the spec owner)/;
    expect(results.filter((r) => !filled.test(r))).toEqual([]);
    expect(report).toMatch(/^## Recommendation: (?:GO|NO-GO)\b/m);
  });
});

describe('WP-1005 AC2 the review table lists every landing sentence and table row', () => {
  const rows = reviewRows(report);

  it('WP-1005 AC2 every claims register entry and role table row has a review row, and no row names another', () => {
    expect(tableRoles).toEqual(['Admin', 'Developer', 'Operator', 'Viewer']);
    expect([...rows.keys()].sort()).toEqual([...expectedKeys].sort());
  });

  it('WP-1005 AC2 each row quotes the start of its sentence and names the test or code checked', () => {
    const texts = new Map(register.claims.map((c) => [c.id, plain(c.text)]));
    const bad: string[] = [];
    for (const [key, cells] of rows) {
      if (cells.length !== 3 || cells.some((c) => c === '')) {
        bad.push(`${key}: needs text, checked against and contradictions`);
        continue;
      }
      const [quoted = '', checked = ''] = cells;
      const text = texts.get(key);
      const start = quoted.replace(/…$/, '').replace(/\\\|/g, '|');
      if (text !== undefined && !text.startsWith(start)) bad.push(`${key}: text is not its claim`);
      if (text === undefined && !quoted.startsWith(`${key.slice('table:'.length)}:`))
        bad.push(`${key}: text does not name its role`);
      const paths = [...checked.matchAll(/`([^`]+)`/g)].map((m) => m[1] ?? '');
      if (paths.length === 0) bad.push(`${key}: names no test or code`);
      for (const path of paths.filter((p) => p.includes('/')))
        if (!existsSync(join(REPO, path.replace(/#.*$/, '')))) bad.push(`${key}: ${path} is gone`);
    }
    expect(bad).toEqual([]);
  });

  it('WP-1005 AC2 each contradiction is fixed or recorded', () => {
    const open = [...rows].filter(
      ([, cells]) => !/^(?:None|Fixed|Recorded)\b/.test(cells[2] ?? ''),
    );
    expect(open.map(([key]) => key)).toEqual([]);
    const questions = readdirSync(join(REPO, 'specs/questions'));
    for (const [key, cells] of rows) {
      if (!/^Recorded\b/.test(cells[2] ?? '')) continue;
      // A wrong code is raised as a question (WP-1005 deliverable 1).
      const q = /\b(Q-\d+)\b/.exec(cells[2] ?? '')?.[1] ?? '?';
      const file = questions.some((f) => f === `${q}.md` || f.startsWith(`${q}-`));
      expect(file, `${key}: ${q} has no question file`).toBe(true);
    }
  });
});

describe('WP-1005 AC4 AC5 the runbook steps a person runs', () => {
  const steps = runbookSteps(runbook);
  const stepOf = (re: RegExp) => [...steps].find(([, body]) => re.test(body.split('\n')[0] ?? ''));
  const itemCites = (n: number, id: string | undefined) =>
    (items(report).get(n) ?? '').includes(id ?? '?');

  it('WP-1005 AC4 the manual keyboard, reduced motion and screen-reader passes record their result', () => {
    const keyboard = stepOf(/keyboard/i);
    const reader = stepOf(/screen reader/i);
    expect(keyboard).toBeDefined();
    expect(reader).toBeDefined();
    for (const [id, body] of [keyboard, reader].filter((s) => s !== undefined)) {
      expect(body, id).toContain('- **Record**:');
      expect(itemCites(4, id), id).toBe(true);
    }
    expect(keyboard?.[1]).toMatch(/reduced motion/i);
    expect(keyboard?.[1]).toMatch(/light/);
    expect(keyboard?.[1]).toMatch(/dark/);
  });

  it('WP-1005 deliverable 3 each clip is played in current Chrome, Firefox and Safari', () => {
    const play = stepOf(/clip/i);
    expect(play).toBeDefined();
    for (const browser of ['Chrome', 'Firefox', 'Safari']) expect(play?.[1]).toContain(browser);
    expect(itemCites(4, play?.[0])).toBe(true);
  });

  it('WP-1005 AC5 deliverable 2 the shots and clips rerun is a local step of item 5 with an empty result', () => {
    const shots = [...steps].find(([, body]) => body.includes('pnpm landing:shots'));
    expect(shots).toBeDefined();
    expect(shots?.[1]).toMatch(/never in GitHub Actions/);
    expect(shots?.[1]).toContain('- **Record**:');
    expect(itemCites(5, shots?.[0])).toBe(true);
  });

  it('WP-1005 deliverable 3 the served page is checked signed out on a clean local stack', () => {
    const served = stepOf(/signed out/i);
    expect(served).toBeDefined();
    expect(served?.[1]).toContain('/welcome');
    expect(served?.[1]).toContain('pnpm stack:health');
    expect(itemCites(3, served?.[0])).toBe(true);
  });
});

describe('WP-1005 AC6 invented data over docs/landing', () => {
  it('WP-1005 AC6 ADR-012 Q-1095 the clean-room scan passes over docs/landing', () => {
    const result = scanCleanRoom(REPO, ['docs/landing']);
    expect(result.files).toContain('docs/landing/claims.yaml');
    expect(result.files).toContain('docs/landing/assets/how-it-works.svg');
    expect(result.findings.map(formatFinding)).toEqual([]);
    // Exceptions for other roots match nothing here; only problems with the scan itself count.
    expect(result.problems.filter((p) => !p.endsWith('matches nothing; remove it'))).toEqual([]);
  });
});
