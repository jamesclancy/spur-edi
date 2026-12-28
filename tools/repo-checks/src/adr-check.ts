import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** Required `##` headings of an ADR, in order (WP-009, REQ-CON-009). */
export const ADR_HEADINGS = [
  '## Context',
  '## Decision',
  '## Alternatives',
  '## Consequences',
  '## Revisit when',
] as const;

/** Header lines that follow the title, before the first heading. */
export const ADR_META_FIELDS = ['Status', 'Date', 'Deciders', 'Spec refs'] as const;

export interface AdrProblem {
  path: string;
  problem: string;
}

export interface ParsedAdr {
  number: string | null;
  title: string | null;
  meta: Partial<Record<string, string>>;
  sections: Partial<Record<string, string>>;
}

const FILE_NAME = /^(\d{3})-[a-z0-9]+(?:-[a-z0-9]+)*\.md$/;
const TITLE = /^# ADR-(\d{3}): (.+)$/;
const META = /^([A-Z][A-Za-z ]*): ?(.*)$/;

/** Splits an ADR into its title, header fields and `##` sections. */
export function parseAdr(content: string): ParsedAdr {
  const lines = content.split(/\r?\n/);
  const title = TITLE.exec(lines[0] ?? '');
  const meta: Record<string, string> = {};
  const sections: Record<string, string[]> = {};
  let current: string | null = null;
  for (const line of lines.slice(1)) {
    if (line.startsWith('## ')) {
      current = line.slice(3).trim();
      sections[current] = [];
    } else if (current !== null) {
      sections[current]?.push(line);
    } else {
      const m = META.exec(line);
      if (m?.[1] && m[2] !== undefined) meta[m[1]] = m[2].trim();
    }
  }
  return {
    number: title?.[1] ?? null,
    title: title?.[2] ?? null,
    meta,
    sections: Object.fromEntries(
      Object.entries(sections).map(([k, v]) => [k, v.join('\n').trim()]),
    ),
  };
}

/** Problems with one ADR file: name, title line, header fields, headings in order. */
export function checkAdrFile(fileName: string, content: string): string[] {
  const nameMatch = FILE_NAME.exec(fileName);
  if (!nameMatch) return [`file name must be NNN-kebab-title.md (found "${fileName}")`];
  const problems: string[] = [];
  const firstLine = content.split(/\r?\n/)[0] ?? '';
  const adr = parseAdr(content);
  if (adr.number !== nameMatch[1] || !adr.title) {
    problems.push(`first line must be "# ADR-${nameMatch[1]}: <title>" (found "${firstLine}")`);
  }
  for (const field of ADR_META_FIELDS) {
    if (adr.meta[field] === undefined) problems.push(`missing "${field}:" line`);
  }
  const found = content
    .split(/\r?\n/)
    .filter((l) => l.startsWith('## '))
    .map((l) => l.trim());
  const missing = ADR_HEADINGS.filter((h) => !found.includes(h));
  for (const h of missing) problems.push(`missing heading "${h}"`);
  if (missing.length === 0) {
    const order = found.filter((h) => (ADR_HEADINGS as readonly string[]).includes(h));
    if (order.join('\n') !== ADR_HEADINGS.join('\n')) {
      problems.push(
        `headings must be in this order: ${ADR_HEADINGS.join(', ')} (found ${order.join(', ')})`,
      );
    }
  }
  return problems;
}

/** Problems with the README index: every ADR file must be linked. */
export function checkAdrIndex(readme: string, files: readonly string[]): string[] {
  return files
    .filter((f) => !readme.includes(`(${f})`))
    .map((f) => `README index does not link ${f}`);
}

/**
 * Problems with ADR numbering: sorted file names must run 001, 002, ... with no gap and no
 * duplicate number. Any count is accepted, so ADRs after ADR-012 pass when they follow on.
 */
export function checkAdrNumbering(files: readonly string[]): AdrProblem[] {
  const problems: AdrProblem[] = [];
  const seen = new Map<string, string>();
  for (const f of files) {
    const number = f.slice(0, 3);
    const first = seen.get(number);
    if (first === undefined) seen.set(number, f);
    else problems.push({ path: f, problem: `duplicate ADR number ${number} (also ${first})` });
  }
  [...files].sort().forEach((f, i) => {
    const expected = String(i + 1).padStart(3, '0');
    if (!f.startsWith(`${expected}-`)) {
      problems.push({ path: f, problem: `expected ADR number ${expected} at this position` });
    }
  });
  return problems;
}

/** Checks every ADR in a directory, numbering without gaps from 001, and the README index. */
export function checkAdrDirectory(dir: string): AdrProblem[] {
  if (!existsSync(dir)) return [];
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.md') && f !== 'README.md')
    .sort();
  const problems: AdrProblem[] = files.flatMap((f) =>
    checkAdrFile(f, readFileSync(join(dir, f), 'utf8')).map((problem) => ({ path: f, problem })),
  );
  problems.push(...checkAdrNumbering(files));
  const readmePath = join(dir, 'README.md');
  if (!existsSync(readmePath)) {
    problems.push({ path: 'README.md', problem: 'README.md is missing' });
  } else {
    const readme = readFileSync(readmePath, 'utf8');
    for (const problem of checkAdrIndex(readme, files))
      problems.push({ path: 'README.md', problem });
  }
  return problems;
}
