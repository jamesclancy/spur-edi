import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  fieldsOf,
  GETTING_STARTED_STEPS,
  type GuidePage,
  parseGuidePage,
  rowsOf,
  substitute,
} from '../e2e/journeys/getting-started-page.ts';

// WP-904: the step tables of docs/guide/getting-started.md, which the @getting-started stack
// journey performs, and the text rules for the two new guide pages and the README.

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(repo(path), 'utf8');
const GUIDE = 'docs/guide/getting-started.md';
const CONCEPTS = 'docs/guide/concepts.md';

describe('parseGuidePage', () => {
  const page = `# Title

## Step 1: one {#step-one}

On **Screen** (\`/t/acme/one\`), select **Go**.

| Field | Value |
| --- | --- |
| Code | \`ABC\` |
| Folder | \`{demo}/in\` |
| Plain | words here |
| Pipe | \`a\\|b\` |

| Field | Value |
| --- | --- |
| Second table | \`x\` |

## Not a step

| Field | Value |
| --- | --- |
| Ignored | \`y\` |

### Step 2 {#step-two}

| Screen | Find the row with | It shows |
| --- | --- | --- |
| Inbound | \`a.csv\` \`b\` | \`IN\` |

\`\`\`csv file=a.csv
HDR,1
LIN,2
\`\`\`

\`\`\`sh
not a file
\`\`\`
`;

  it('WP-904 AC1 reads each marked step: its screen, its tables in order and its rows', () => {
    const parsed = parseGuidePage(page);
    expect([...parsed.steps.keys()]).toEqual(['step-one', 'step-two']);
    const one = parsed.steps.get('step-one');
    expect(one?.screen).toBe('/t/acme/one');
    expect(one?.tables).toHaveLength(2);
    expect(fieldsOf(parsed, 'step-one')).toEqual([
      { field: 'Code', value: 'ABC' },
      { field: 'Folder', value: '{demo}/in' },
      { field: 'Plain', value: 'words here' },
      { field: 'Pipe', value: 'a|b' },
    ]);
    expect(fieldsOf(parsed, 'step-one', 1)).toEqual([{ field: 'Second table', value: 'x' }]);
    const two = parsed.steps.get('step-two');
    expect(two?.screen).toBeUndefined();
    expect(rowsOf(parsed, 'step-two')).toEqual([
      { Screen: ['Inbound'], 'Find the row with': ['a.csv', 'b'], 'It shows': ['IN'] },
    ]);
  });

  it('WP-904 AC1 reads file blocks by name and leaves other code blocks out', () => {
    const parsed = parseGuidePage(page);
    expect([...parsed.files.keys()]).toEqual(['a.csv']);
    expect(parsed.files.get('a.csv')).toBe('HDR,1\nLIN,2\n');
  });

  it('WP-904 AC1 refuses a page the journey could not follow', () => {
    expect(() => parseGuidePage('## A {#step-a}\n\nno table\n')).toThrow(/step-a has no table/);
    expect(() =>
      parseGuidePage(
        '## A {#step-a}\n\n| Field | Value |\n| --- | --- |\n| X | `1` |\n\n## B {#step-a}\n',
      ),
    ).toThrow(/step-a.*more than once/);
    expect(() => parseGuidePage('```txt file=a.txt\n1\n```\n```txt file=a.txt\n2\n```\n')).toThrow(
      /a\.txt.*more than once/,
    );
    expect(() => parseGuidePage('```txt file=a.txt\nnever closed\n')).toThrow(/a\.txt.*closed/);
    expect(() =>
      parseGuidePage('## A {#step-a}\n\n| Field | Value |\n| --- | --- |\n| X | `1` | extra |\n'),
    ).toThrow(/step-a.*3 cells.*2 columns/);
    const parsed = parseGuidePage('## A {#step-a}\n\n| Name | Other |\n| --- | --- |\n| X | Y |\n');
    expect(() => fieldsOf(parsed, 'step-a')).toThrow(/step-a.*Field \| Value/);
    expect(() => fieldsOf(parsed, 'step-b')).toThrow(/no step step-b/);
    expect(() => fieldsOf(parsed, 'step-a', 3)).toThrow(/step-a has no table 4/);
  });

  it('WP-904 AC1 substitutes the demo folder and refuses an unknown placeholder', () => {
    expect(substitute('{demo}/tutorial/in', { demo: '/x/.data/demo' })).toBe(
      '/x/.data/demo/tutorial/in',
    );
    // Channel filename templates keep their own placeholders.
    expect(substitute('{businessRef}.json', { demo: '/x' })).toBe('{businessRef}.json');
  });
});

describe('the getting-started page', () => {
  let page: GuidePage;
  it('WP-904 AC1 has every step the journey performs, in its order, each with a table', () => {
    page = parseGuidePage(read(GUIDE));
    expect([...page.steps.keys()]).toEqual([...GETTING_STARTED_STEPS]);
    for (const [id, step] of page.steps) {
      expect(step.tables.length, id).toBeGreaterThan(0);
      for (const table of step.tables) expect(table.rows.length, id).toBeGreaterThan(0);
    }
  });

  it('WP-904 AC1 names a console screen for every step done in the console', () => {
    page = parseGuidePage(read(GUIDE));
    const withScreen = [...page.steps].filter(([, s]) => s.screen !== undefined);
    expect(withScreen.map(([id]) => id)).toEqual(
      GETTING_STARTED_STEPS.filter((id) => !['step-test-case', 'step-delivered'].includes(id)),
    );
    for (const [id, step] of withScreen) expect(step.screen, id).toMatch(/^\/t\/acme\//);
  });

  it('WP-904 AC1 every file a table names is on the page or in the repository', () => {
    page = parseGuidePage(read(GUIDE));
    const named = [...page.steps.values()]
      .flatMap((s) => s.tables.flatMap((t) => t.rows.flat()))
      .flat()
      .filter((v) => /\.(csv|json|ts|yaml)$/.test(v) && !v.includes('{'));
    expect(named.length).toBeGreaterThan(0);
    for (const name of named) {
      if (name.includes('/')) expect(existsSync(repo(name)), name).toBe(true);
      else if (name !== 'PO-7001.json') expect(page.files.has(name), name).toBe(true);
    }
  });

  it('WP-904 AC1 the test case input is the file the tutorial drops, and the expected output parses', () => {
    page = parseGuidePage(read(GUIDE));
    const drop = fieldsOf(page, 'step-run').find((f) => f.field === 'File')?.value;
    const input = fieldsOf(page, 'step-test-case').find((f) => f.field === 'Input file')?.value;
    expect(drop).toBe(input);
    expect(() => JSON.parse(page.files.get('expected.json') ?? '')).not.toThrow();
    expect(() => JSON.parse(page.files.get('ctx.json') ?? '')).not.toThrow();
    expect(() => JSON.parse(page.files.get('claims.json') ?? '')).not.toThrow();
  });
});

describe('the guide pages and the README', () => {
  const pages = [GUIDE, CONCEPTS].map((p) => [p, read(p)] as const);
  const all = [...pages, ['README.md', read('README.md')] as const];

  it('WP-904 AC5 the pages name only invented hosts and the local stack', () => {
    for (const [path, text] of pages) {
      const hosts = [...text.matchAll(/\bhttps?:\/\/([^/\s:)`]+)/g)].map((m) => m[1] ?? '');
      for (const host of hosts)
        expect(host, path).toMatch(/^(localhost|127\.0\.0\.1|(.+\.)?example\.(com|net))$/);
      const emails = [...text.matchAll(/[\w.+-]+@([\w-]+(\.[\w-]+)+)/g)].map((m) => m[1] ?? '');
      for (const domain of emails)
        expect(domain, path).toMatch(/^(spur\.local|example\.(com|net))$/);
    }
  });

  it('WP-904 AC5 the pages hold no X12 or UN/EDIFACT interchange content', () => {
    for (const [path, text] of pages) {
      // Envelope and message segments as they appear in a file: ISA*, GS*, ST*, UNB+, UNH+ ...
      expect(text, path).not.toMatch(/\b(ISA|GS|ST|BEG|UNA|UNB|UNH|BGM|NAD)[*+:]/);
      expect(text, path).not.toMatch(/\b(850|855|856|810|997|999)\b/);
    }
  });

  it('WP-904 AC4 nothing calls the product released, v1.0 or production-ready (Q-1092)', () => {
    for (const [path, text] of all) {
      expect(text, path).not.toMatch(/production[- ]ready/i);
      expect(text, path).not.toMatch(/(?<![\w-])v?1\.0(\.0)?\b/);
      expect(text, path).not.toMatch(/\b(is|was|now) released\b|\bgenerally available\b/i);
    }
  });

  it('WP-904 AC4 the README names no missing package that exists, and links the guide', () => {
    const readme = read('README.md');
    expect(readme).not.toMatch(/not in the repository/i);
    const paths = [...readme.matchAll(/`((?:apps|packages|tools)\/[\w.-]+)`/g)].map((m) => m[1]);
    expect(paths.length).toBeGreaterThan(0);
    for (const path of paths) expect(existsSync(repo(path ?? '')), path).toBe(true);
    expect(readme).toMatch(/^## Use Spur$/m);
    expect(readme).toContain('(docs/guide/index.md)');
    expect(readme).toContain('(docs/guide/getting-started.md)');
    expect(readme).toContain('(docs/guide/concepts.md)');
  });
});
