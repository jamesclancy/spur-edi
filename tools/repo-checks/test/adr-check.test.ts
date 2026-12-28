import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ADR_HEADINGS,
  checkAdrDirectory,
  checkAdrFile,
  checkAdrIndex,
  checkAdrNumbering,
  parseAdr,
} from '../src/adr-check.ts';
import { fixture, readFixture, readRepoFile, repoRoot } from './helpers.ts';

const check = (file: string) => checkAdrFile(file, readFixture('adr', file));

const adrDir = join(repoRoot, 'specs/adr');
const adrFiles = (): string[] =>
  readdirSync(adrDir)
    .filter((f) => /^\d{3}-.*\.md$/.test(f))
    .sort();
const adr = (number: string) => {
  const file = adrFiles().find((f) => f.startsWith(`${number}-`));
  if (!file) throw new Error(`ADR ${number} not found`);
  return parseAdr(readRepoFile('specs/adr', file));
};
const allAdrs = () =>
  adrFiles().map((f) => ({ file: f, ...parseAdr(readRepoFile('specs/adr', f)) }));

describe('adr-check (heading check)', () => {
  it('REQ-CON-009 WP-009 AC1 adr-check passes an ADR with the required headings in order', () => {
    expect(check('001-valid-decision.md')).toEqual([]);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails an ADR missing a required heading', () => {
    expect(check('002-missing-heading.md')).toEqual(['missing heading "## Alternatives"']);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails an ADR whose headings are out of order', () => {
    expect(check('003-out-of-order.md')).toEqual([
      `headings must be in this order: ${ADR_HEADINGS.join(', ')} (found ## Context, ## Alternatives, ## Decision, ## Consequences, ## Revisit when)`,
    ]);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails an ADR without a Status: line', () => {
    expect(check('004-no-status.md')).toEqual(['missing "Status:" line']);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails an ADR whose title number differs from its file name', () => {
    expect(check('005-wrong-number.md')).toEqual([
      'first line must be "# ADR-005: <title>" (found "# ADR-009: Wrong number")',
    ]);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails a file name that is not NNN-kebab-title.md', () => {
    expect(check('006_Bad_Name.md')).toEqual([
      'file name must be NNN-kebab-title.md (found "006_Bad_Name.md")',
    ]);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check reports gaps in numbering and README entries that are missing', () => {
    const problems = checkAdrDirectory(fixture('adr'));
    expect(problems).toContainEqual({ path: 'README.md', problem: 'README.md is missing' });
    expect(problems).toContainEqual({
      path: '002-missing-heading.md',
      problem: 'missing heading "## Alternatives"',
    });
    expect(checkAdrIndex('| [ADR-001](001-a.md) |', ['001-a.md', '002-b.md'])).toEqual([
      'README index does not link 002-b.md',
    ]);
  });
});

const numbered = (...numbers: number[]) =>
  numbers.map((n) => `${String(n).padStart(3, '0')}-decision-${n}.md`);
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);

describe('adr-check (numbering)', () => {
  it('REQ-CON-009 WP-009 AC1 adr-check accepts ADRs after 012 when numbering is contiguous', () => {
    expect(checkAdrNumbering(numbered(...range(1, 12)))).toEqual([]);
    expect(checkAdrNumbering(numbered(...range(1, 14)))).toEqual([]);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails a gap in numbering (001 to 012 then 014)', () => {
    expect(checkAdrNumbering(numbered(...range(1, 12), 14))).toEqual([
      { path: '014-decision-14.md', problem: 'expected ADR number 013 at this position' },
    ]);
  });

  it('REQ-CON-009 WP-009 AC1 adr-check fails a duplicate ADR number', () => {
    const files = [...numbered(...range(1, 12)), '012-another-decision.md'].sort();
    expect(checkAdrNumbering(files)).toEqual([
      {
        path: '012-decision-12.md',
        problem: 'duplicate ADR number 012 (also 012-another-decision.md)',
      },
      { path: '012-decision-12.md', problem: 'expected ADR number 013 at this position' },
    ]);
  });
});

describe('ADR-001 to ADR-012 and later ADRs in specs/adr', () => {
  it('REQ-CON-009 WP-009 AC1 ADR files 001 to 012 exist, later ADRs follow on, all pass the heading check', () => {
    const numbers = adrFiles().map((f) => f.slice(0, 3));
    expect(numbers.length).toBeGreaterThanOrEqual(12);
    expect(numbers.slice(0, 12)).toEqual(range(1, 12).map((n) => String(n).padStart(3, '0')));
    expect(numbers).toEqual(range(1, numbers.length).map((n) => String(n).padStart(3, '0')));
    expect(checkAdrDirectory(adrDir)).toEqual([]);
  });

  // The gatekeeper accepted ADR-003, 005, 006, 008, 009, 010 and 011 at Gate G0; the rest stay
  // Proposed until their gates (specs/adr/README.md).
  it('REQ-CON-009 WP-009 AC1 every ADR is Proposed or Accepted and has Date, Deciders and Spec refs lines', () => {
    for (const a of allAdrs()) {
      expect(a.meta.Status, a.file).toMatch(/^(Proposed|Accepted)\b/);
      expect(a.meta.Date, a.file).toMatch(/^\d{4}-\d{2}-\d{2}$/);
      expect(a.meta.Deciders, a.file).toBeDefined();
      expect(a.meta['Spec refs'], a.file).toBeDefined();
    }
  });

  it('REQ-SCR-014 WP-009 AC2 ADR-004 is the script engine decision with the ScriptRuntime port and isolated-vm fallback', () => {
    const a = adr('004');
    expect(a.title).toBe('Script engine');
    expect(a.meta['Spec refs']).toMatch(/D-05/);
    expect(a.meta['Spec refs']).toMatch(/REQ-SCR-014/);
    const text = Object.values(a.sections).join('\n');
    expect(text).toMatch(/`ScriptRuntime`/);
    expect(text).toMatch(/isolated-vm/);
    expect(a.sections['Revisit when']).toMatch(/G2/);
  });

  it('WP-009 AC3 every decision D-01 to D-11 is covered by exactly one ADR', () => {
    const owners = (id: string) =>
      allAdrs().filter((a) => new RegExp(`\\b${id}\\b`).test(a.meta['Spec refs'] ?? ''));
    const expected: Record<string, string> = {
      'D-01': '001',
      'D-02': '003',
      'D-03': '005',
      'D-04': '007',
      'D-05': '004',
      'D-06': '006',
      'D-07': '008',
      'D-08': '009',
      'D-09': '010',
      'D-10': '012',
      'D-11': '002',
    };
    for (const [id, number] of Object.entries(expected)) {
      expect(
        owners(id).map((a) => a.file.slice(0, 3)),
        id,
      ).toEqual([number]);
    }
  });

  it('WP-009 AC3 every section 5 stack row is covered by an ADR and mapped in the README index', () => {
    const section5 = readRepoFile('specs/sections/05-technology-stack.md');
    const rows = section5
      .split('\n')
      .filter((l) => l.startsWith('| ') && !l.startsWith('| Area') && !l.startsWith('| ---'))
      .map((l) => l.split('|')[1]?.trim() ?? '');
    expect(rows.length).toBeGreaterThan(20);
    const readme = readRepoFile('specs/adr/README.md');
    for (const row of rows) {
      const covering = allAdrs().filter((a) => (a.meta['Spec refs'] ?? '').includes(row));
      expect(covering.length, row).toBeGreaterThanOrEqual(1);
      expect(readme, row).toMatch(
        new RegExp(`\\| ${row.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\| ADR-\\d{3}`),
      );
    }
    for (let d = 1; d <= 11; d++) {
      expect(readme).toMatch(new RegExp(`\\| D-${String(d).padStart(2, '0')} \\| ADR-\\d{3}`));
    }
  });

  it('WP-009 AC5 each ADR lists every alternative named for its decision in section 20', () => {
    const expected: Record<string, RegExp[]> = {
      '001': [/napi-rs/, /wasm-bindgen/, /all-Rust backend/i, /async-graphql/, /rquickjs/],
      '003': [/Postgres only/i, /DynamoDB only/i, /Aurora DSQL/],
      '004': [/isolated-vm/],
      '005': [/OpenSearch Serverless/, /ClickHouse Cloud/],
      '006': [/One deployment per customer/i],
      '007': [/ECS Fargate/],
      '008': [/SST v3/],
      '009': [/Vercel/, /Amplify Hosting/],
      '010': [/Auth0/, /Microsoft Entra ID/],
      '012': [/ASC X12/, /authori[sz]ed data partner/i],
    };
    for (const [number, patterns] of Object.entries(expected)) {
      const alternatives = adr(number).sections.Alternatives ?? '';
      for (const p of patterns) expect(alternatives, `ADR-${number} ${p}`).toMatch(p);
    }
    expect(adr('002').sections.Alternatives).toMatch(/[Nn]one/);
  });

  it('WP-009 AC6 decisions gated after G0 state the gate and the evidence that settles them', () => {
    const later: Record<string, [RegExp, RegExp]> = {
      '001': [/G1/, /WP-113|REQ-GRM-014/],
      '004': [/G2/, /REQ-SCR-014/],
      '007': [/G6/, /cost per million documents/],
      '012': [/G1/, /licen[cs]/i],
    };
    for (const [number, [gate, evidence]] of Object.entries(later)) {
      const a = adr(number);
      expect(a.meta.Status, `ADR-${number} status`).toMatch(gate);
      expect(a.sections['Revisit when'], `ADR-${number} gate`).toMatch(gate);
      expect(a.sections['Revisit when'], `ADR-${number} evidence`).toMatch(evidence);
    }
  });

  it('WP-009 AC7 ADRs link only to section 20 sources and approved dependency docs', () => {
    const section20 = readRepoFile('specs/sections/20-open-decisions-and-risks.md');
    const sources = new Set(section20.match(/https?:\/\/[^\s)]+/g) ?? []);
    for (const a of allAdrs()) {
      const text = readRepoFile('specs/adr', a.file);
      for (const url of text.match(/https?:\/\/[^\s)>]+/g) ?? []) {
        expect(sources.has(url), `${a.file}: ${url}`).toBe(true);
      }
    }
  });
});
