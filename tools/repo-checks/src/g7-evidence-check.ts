import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Gate G7 evidence check (WP-838 deliverable 4, section 17 G7). CI runs every unit and
 * integration suite on each commit of main, a release commit included, and fails when a test
 * fails; what it does not report is a cited test that was renamed, deleted or skipped. This check
 * reads the G7 report template, the P8 security review and the G7 runbook and fails when:
 *
 * - a G7 item (1 to 7) has no evidence item and no runbook step;
 * - an evidence item `` `path` › "name" `` names a file that does not exist, a name that is not
 *   the title of a test or describe declaration in it (a name left in a comment, or a prefix of a
 *   longer title, does not count), a test marked skip, todo or fails, or a file holding `.only(`,
 *   which would skip the rest of its suite; `` `path` › "describe" › "case" `` also needs the case
 *   as a string literal of that block's table;
 * - a runbook step the report cites does not exist, or a step lacks a command, owner, expected
 *   result or evidence field;
 * - the p95 step does not state its sample size, document, environment and computation (AC4);
 * - the review leaves out an entry point or trust boundary WP-838 names (AC2);
 * - a high or critical finding is not fixed, or is fixed with no test cited, or a medium finding
 *   has no P8 backlog entry (AC3).
 */

export const G7_REPORT = 'specs/gates/G7-report.md';
export const P8_REVIEW = 'docs/security/p8-review.md';
export const G7_RUNBOOK = 'docs/runbooks/g7-verification.md';
export const P8_BACKLOG = 'specs/backlog/P8.md';

/** The G7 items of section 17. */
export const G7_ITEMS = [1, 2, 3, 4, 5, 6, 7] as const;

/** Entry points and trust boundaries the review must cover, as `###` headings (WP-838 AC2). */
export const REVIEW_SUBJECTS = [
  'Synchronous endpoints',
  'Hosted MCP',
  'Webhook delivery',
  'Invitation links',
  'Sign-in discovery',
  'Tenant identity providers',
  'Scoped memberships',
  'Assistant tool calls',
  'MCP payload access',
] as const;

/** Fields every runbook step carries. */
export const STEP_FIELDS = ['Command', 'Who', 'Expected', 'Evidence'] as const;

/** Fields the p95 method states (WP-838 AC4). */
export const P95_FIELDS = ['Sample size', 'Document', 'Environment', 'Computation'] as const;

export const SEVERITIES = ['critical', 'high', 'medium', 'low', 'info'] as const;

const EVIDENCE = /`([^`]+)` › "([^"]+)"(?: › "([^"]+)")?/g;
const STEP_REF = /\bG7-(\d{2})\b/g;
const SKIPPED = /\b(?:it|test|describe)\.(?:skip|todo|fails)\b/;
/**
 * A test or describe declaration and its title literal: `it(`, `test.each(table)(`,
 * `describe.skip(` and the like, the title on the same line or the next.
 */
const DECLARATION =
  /\b(it|test|describe)((?:\.\w+(?:\([^()]*\))?)*)\s*\(\s*(['"`])((?:\\.|(?!\3)[^\\])*)\3/g;
const ONLY = /\b(?:it|test|describe)\.only\s*\(/;

export type ReadRepoFile = (path: string) => string | undefined;

/** Reads a file under root, or undefined when it does not exist. */
export const repoReader =
  (root: string): ReadRepoFile =>
  (path) => {
    const full = join(root, path);
    return existsSync(full) ? readFileSync(full, 'utf8') : undefined;
  };

/** Splits markdown into `###` sections: heading text to body. */
export function h3Sections(text: string): Map<string, string> {
  const sections = new Map<string, string>();
  for (const [, title = '', body = ''] of text.matchAll(
    /^### (.+)\n([\s\S]*?)(?=^### |^## |(?![\s\S]))/gm,
  )) {
    sections.set(title.trim(), body);
  }
  return sections;
}

export interface Declaration {
  /** `it`, `test` or `describe`. */
  kind: string;
  /** The title as written, quotes removed. */
  title: string;
  /** Modifiers after the function name, such as `.skip` or `.each([...])`. */
  modifiers: string;
  /** Zero-based line of the declaration. */
  line: number;
}

/** Every test and describe declaration in a test file, comments ignored. */
export function declarations(content: string): Declaration[] {
  const code = content.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, ' '));
  const uncommented = code
    .split('\n')
    .map((line) => line.replace(/^\s*\/\/.*$/, ''))
    .join('\n');
  return [...uncommented.matchAll(DECLARATION)].map((m) => ({
    kind: m[1] ?? '',
    title: m[4] ?? '',
    modifiers: m[2] ?? '',
    line: uncommented.slice(0, m.index).split('\n').length - 1,
  }));
}

/** Problems with every evidence item in text, each prefixed with where. */
export function evidenceProblems(where: string, text: string, read: ReadRepoFile): string[] {
  const problems: string[] = [];
  for (const [, path = '', name = '', table] of text.matchAll(EVIDENCE)) {
    const content = read(path);
    if (content === undefined) {
      problems.push(`${where}: ${path} does not exist`);
      continue;
    }
    const lines = content.split('\n');
    const all = declarations(content);
    const at = all.findIndex((d) => d.title === name);
    const found = all[at];
    if (found === undefined) problems.push(`${where}: "${name}" is not in ${path}`);
    else {
      if (
        /\.(?:skip|todo|fails)\b/.test(found.modifiers) ||
        SKIPPED.test(lines.slice(Math.max(0, found.line - 2), found.line + 1).join('\n'))
      )
        problems.push(`${where}: "${name}" in ${path} is skipped`);
      if (table !== undefined) {
        // The block runs to the next describe, or to the end of the file.
        const end = all.slice(at + 1).find((d) => d.kind === 'describe' && d.line > found.line);
        const block = lines.slice(found.line, end === undefined ? undefined : end.line).join('\n');
        const literal = new RegExp(`(['"\`])${table.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\1`);
        if (!literal.test(block))
          problems.push(`${where}: case "${table}" is not in "${name}" of ${path}`);
      }
    }
    if (ONLY.test(content)) problems.push(`${where}: ${path} holds .only(, skipping other tests`);
  }
  return problems;
}

/** Runbook steps: `### G7-nn title` to body. */
export function runbookSteps(text: string): Map<string, string> {
  const steps = new Map<string, string>();
  for (const [title, body] of h3Sections(text)) {
    const id = /^(G7-\d{2}) /.exec(title)?.[1];
    if (id !== undefined) steps.set(id, `${title}\n${body}`);
  }
  return steps;
}

/** Problems with the runbook's own steps: missing fields, and the p95 method (AC4). */
export function runbookProblems(text: string): string[] {
  const problems: string[] = [];
  const steps = runbookSteps(text);
  if (steps.size === 0) problems.push(`${G7_RUNBOOK}: no G7-nn steps`);
  for (const [id, body] of steps) {
    for (const field of STEP_FIELDS)
      if (!body.includes(`- **${field}**:`)) problems.push(`${G7_RUNBOOK}: ${id} has no ${field}`);
  }
  const p95 = [...steps.entries()].find(([, body]) => /\bp95\b/.test(body.split('\n')[0] ?? ''));
  if (p95 === undefined) problems.push(`${G7_RUNBOOK}: no step whose title names the p95`);
  else
    for (const field of P95_FIELDS)
      if (!p95[1].includes(`- **${field}**:`))
        problems.push(`${G7_RUNBOOK}: ${p95[0]} (p95) does not state ${field}`);
  return problems;
}

/** Problems with the report: each G7 item cites evidence or runbook steps that exist. */
export function reportProblems(text: string, runbook: string, read: ReadRepoFile): string[] {
  const problems: string[] = [];
  const steps = runbookSteps(runbook);
  const items = new Map<number, string>();
  for (const [title, body] of h3Sections(text)) {
    const n = /^Item (\d)\b/.exec(title)?.[1];
    if (n !== undefined) items.set(Number(n), body);
  }
  for (const n of G7_ITEMS) {
    const body = items.get(n);
    if (body === undefined) {
      problems.push(`${G7_REPORT}: no "### Item ${n}" section`);
      continue;
    }
    const refs = [...body.matchAll(STEP_REF)].map((m) => `G7-${m[1]}`);
    if (body.match(EVIDENCE) === null && refs.length === 0)
      problems.push(`${G7_REPORT}: item ${n} cites no test and no runbook step`);
    for (const ref of refs)
      if (!steps.has(ref))
        problems.push(`${G7_REPORT}: item ${n} cites ${ref}, not in the runbook`);
    if (!/^- \*\*Result\*\*:/m.test(body))
      problems.push(`${G7_REPORT}: item ${n} has no Result field`);
  }
  problems.push(...evidenceProblems(G7_REPORT, text, read));
  return problems;
}

export interface Finding {
  id: string;
  severity: string;
  status: string;
}

/** Finding rows: `| P8-Fnn | severity | ... | status |`, status in the last cell. */
export function findings(text: string): Finding[] {
  return text
    .split('\n')
    .filter((line) => /^\| P8-F\d{2} \|/.test(line))
    .map((line) => {
      const cells = line
        .split('|')
        .slice(1, -1)
        .map((c) => c.trim());
      return {
        id: cells[0] ?? '',
        severity: (cells[1] ?? '').toLowerCase(),
        status: cells.at(-1) ?? '',
      };
    });
}

/** Problems with the review: subjects covered, evidence, and finding status rules (AC2, AC3). */
export function reviewProblems(text: string, backlog: string, read: ReadRepoFile): string[] {
  const problems: string[] = [];
  const headings = [...h3Sections(text).keys()];
  for (const subject of REVIEW_SUBJECTS)
    if (!headings.some((h) => h.startsWith(subject)))
      problems.push(`${P8_REVIEW}: no "### ${subject}" section`);
  const backlogTitles = new Set(
    [...backlog.matchAll(/^- \*\*(.+?)\*\*/gm)].map(([, title = '']) => title.replace(/\.$/, '')),
  );
  for (const f of findings(text)) {
    if (!(SEVERITIES as readonly string[]).includes(f.severity)) {
      problems.push(`${P8_REVIEW}: ${f.id} has severity "${f.severity}"`);
      continue;
    }
    if (f.severity === 'critical' || f.severity === 'high') {
      if (!/^Fixed\b/.test(f.status))
        problems.push(`${P8_REVIEW}: ${f.id} is ${f.severity} and not fixed`);
      else if (f.status.match(EVIDENCE) === null)
        problems.push(`${P8_REVIEW}: ${f.id} is ${f.severity} and fixed with no test cited`);
    }
    if (f.severity === 'medium' && !/^Fixed\b/.test(f.status)) {
      const title = /P8 backlog "([^"]+)"/.exec(f.status)?.[1];
      if (title === undefined)
        problems.push(`${P8_REVIEW}: ${f.id} is medium with no P8 backlog entry`);
      else if (!backlogTitles.has(title.replace(/\.$/, '')))
        problems.push(`${P8_REVIEW}: ${f.id} cites P8 backlog "${title}", not in ${P8_BACKLOG}`);
    }
  }
  problems.push(...evidenceProblems(P8_REVIEW, text, read));
  return problems;
}

/** Every G7 evidence problem in the repository at root. */
export function checkG7Evidence(read: ReadRepoFile): string[] {
  const report = read(G7_REPORT);
  const review = read(P8_REVIEW);
  const runbook = read(G7_RUNBOOK);
  const backlog = read(P8_BACKLOG) ?? '';
  const missing = [
    [G7_REPORT, report],
    [P8_REVIEW, review],
    [G7_RUNBOOK, runbook],
  ]
    .filter(([, text]) => text === undefined)
    .map(([path]) => `${path} does not exist`);
  if (report === undefined || review === undefined || runbook === undefined) return missing;
  return [
    ...runbookProblems(runbook),
    ...reportProblems(report, runbook, read),
    ...reviewProblems(review, backlog, read),
  ];
}
