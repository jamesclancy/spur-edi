// WP-1003: the landing page's content. Ties the page to the console's role rules and the section 15
// matrix (AC3), to the guide's page and anchor index (AC2), and to the claims register in
// docs/landing/claims.yaml (AC4); scans it for invented data only (AC5) and checks its link text,
// heading levels and diagram text (AC7). The build, wording, budget and manifest checks of WP-1001
// and WP-1002 run in landing.test.ts and landing-shots.test.ts.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Lexer, type Token, type Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { z } from 'zod';
import { buildLanding } from '../src/landing/build.ts';
import { captionsFile, parseCaptions } from '../src/landing/captions.ts';
import { svgTitleDesc } from '../src/landing/images.ts';
import { type LandingSource, parseLanding } from '../src/landing/source.ts';
import { buildSite } from '../src/site.ts';
import {
  atLeast,
  lowestOf,
  ROLE_COLUMNS,
  type Role,
  readCapabilities,
  readRoleOrder,
  repoFile,
  SECTION_15,
  tableUnder,
  withoutNote,
} from './access-sources.ts';
import { plainText } from './guide-sources.ts';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
const landingDir = join(repoRoot, 'docs/landing');
const guide = buildSite(join(repoRoot, 'docs/guide')).index.pages;
const built = buildLanding(landingDir, guide);
const page = built.files.get('index.html')?.toString('utf8') ?? '';

function loadSource(): LandingSource {
  const parsed = parseLanding(readFileSync(join(landingDir, 'landing.yaml'), 'utf8'));
  if (parsed.source === undefined) throw new Error(parsed.problems.join('\n'));
  return parsed.source;
}
const source = loadSource();

/** A part of the page, from its h2 to the end of its section. */
function partHtml(id: string): string {
  const start = page.indexOf(`<h2 id="${id}">`);
  if (start < 0) throw new Error(`no part ${id}`);
  return page.slice(start, page.indexOf('</section>', start));
}

const hrefsOf = (html: string) => [...html.matchAll(/<a href="([^"]*)"/g)].map((m) => m[1] ?? '');
const GUIDE = '../docs/';

/** The Markdown of a part's text and fragment blocks, in order. */
function partMarkdown(id: string): { label: string; markdown: string }[] {
  const part = source.parts.find((p) => p.id === id);
  if (part === undefined) throw new Error(`no part ${id}`);
  return part.blocks.flatMap((block) => {
    if (block.kind === 'text')
      return [{ label: `landing.yaml ${block.key}`, markdown: block.text }];
    if (block.kind === 'markdown') {
      return [{ label: block.file, markdown: readFileSync(join(landingDir, block.file), 'utf8') }];
    }
    return [];
  });
}

// ---------------------------------------------------------------------------------------------
// The claims register.

const backingSchema = z.union([
  z.strictObject({ guide: z.string().min(1) }),
  z.strictObject({ code: z.string().min(1) }),
  z.strictObject({ test: z.strictObject({ file: z.string().min(1), name: z.string().min(1) }) }),
]);
const registerSchema = z.strictObject({
  claims: z
    .array(
      z.strictObject({
        id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
        text: z.string().trim().min(1),
        backing: z.array(backingSchema).min(1),
      }),
    )
    .min(1),
});
type Register = z.infer<typeof registerSchema>;

function loadRegister(): Register {
  return registerSchema.parse(parse(readFileSync(join(landingDir, 'claims.yaml'), 'utf8')));
}

/** A block's plain text split into sentences. */
const sentencesOf = (text: string): string[] =>
  text
    .replace(/\s+/g, ' ')
    .trim()
    .split(/(?<=[.!?])\s+(?=[A-Z`])/)
    .filter((s) => s !== '');

interface Sentence {
  label: string;
  text: string;
}

/**
 * Every sentence of the page's text: the summary, each paragraph and list item, each table cell
 * that holds a sentence, and the diagram's description. Paragraphs and list items must end as a
 * sentence does, so none escapes the register by leaving out its full stop.
 */
function pageSentences(): { sentences: Sentence[]; unfinished: string[] } {
  const sentences: Sentence[] = [];
  const unfinished: string[] = [];
  const add = (label: string, text: string, mustEnd: boolean) => {
    const clean = text.replace(/\s+/g, ' ').trim();
    if (clean === '') return;
    if (!/[.!?]$/.test(clean)) {
      if (mustEnd) unfinished.push(`${label}: ${clean}`);
      return;
    }
    for (const s of sentencesOf(clean)) sentences.push({ label, text: s });
  };
  add('landing.yaml summary', source.summary, true);
  const visit = (label: string, tokens: readonly Token[]) => {
    for (const token of tokens) {
      if (token.type === 'paragraph') add(label, plainText([token]), true);
      else if (token.type === 'list') {
        for (const item of (token as Tokens.List).items) add(label, plainText(item.tokens), true);
      } else if (token.type === 'table') {
        const table = token as Tokens.Table;
        for (const cell of [...table.header, ...table.rows.flat()]) {
          add(label, plainText(cell.tokens), false);
        }
      }
    }
  };
  for (const part of source.parts) {
    for (const { label, markdown } of partMarkdown(part.id)) {
      visit(label, new Lexer().lex(markdown));
    }
    for (const block of part.blocks) {
      if (block.kind !== 'diagram') continue;
      const svg = readFileSync(join(landingDir, 'assets', block.diagram.file), 'utf8');
      add(`assets/${block.diagram.file} desc`, svgTitleDesc(svg).desc ?? '', true);
    }
    // WP-1006: each clip's captions are page text too, as its transcript and steps.
    for (const block of part.blocks) {
      if (block.kind !== 'clip') continue;
      const file = captionsFile(block.clip.file.replace(/^clips\/(.*)\.webm$/, '$1'));
      const { captions } = parseCaptions(readFileSync(join(landingDir, file), 'utf8'), file);
      for (const line of captions?.lines ?? []) add(file, line.text, true);
    }
  }
  return { sentences, unfinished };
}

/** Why a backing does not hold, or undefined when it does. */
function backingProblem(backing: z.infer<typeof backingSchema>): string | undefined {
  if ('guide' in backing) {
    const [path = '', anchor] = backing.guide.split('#');
    const target = guide.find((p) => p.source === path);
    if (target === undefined) return `no guide page ${path} in the guide index`;
    if (anchor !== undefined && !target.anchors.includes(anchor)) {
      return `no anchor #${anchor} in ${path}`;
    }
    return undefined;
  }
  if ('code' in backing) {
    return existsSync(join(repoRoot, backing.code)) ? undefined : `no file ${backing.code}`;
  }
  const file = join(repoRoot, backing.test.file);
  if (!existsSync(file)) return `no test file ${backing.test.file}`;
  const text = readFileSync(file, 'utf8');
  return text.includes(`'${backing.test.name}`) || text.includes(`\`${backing.test.name}`)
    ? undefined
    : `no test named "${backing.test.name}" in ${backing.test.file}`;
}

// ---------------------------------------------------------------------------------------------
// The role table: each column, the section 15 rows it sums up and the console capabilities.

const ROLE_TABLE_HEADER = [
  'Role',
  'What they do with Spur',
  'See dashboards, lists and traces',
  'Download payloads, retry and resend',
  'Edit and publish configuration',
  'Manage people, keys and secrets',
];

const COLUMN_RULES: Record<string, { matrix: string[]; capabilities: string[] }> = {
  'See dashboards, lists and traces': {
    matrix: ['View dashboards, lists, traces, metadata'],
    capabilities: ['view'],
  },
  'Download payloads, retry and resend': {
    matrix: ['Download payloads, view trees', 'Retry, reprocess, resend, discard, run route'],
    capabilities: ['downloadPayload', 'viewTree', 'retry', 'reprocess', 'resend', 'runRoute'],
  },
  'Edit and publish configuration': {
    matrix: [
      'Edit partners, channels, routes, rules',
      'Edit grammars, mappings, code lists; publish',
    ],
    capabilities: ['editConfig', 'editGrammar', 'editMapping', 'editCodeList', 'publish'],
  },
  'Manage people, keys and secrets': {
    matrix: ['Set channel secrets', 'Users, roles, API keys'],
    capabilities: ['setChannelSecret', 'manageUsers', 'manageApiKeys'],
  },
};

const ROLE_NAMES: Record<Role, string> = {
  ADMIN: 'Admin',
  DEVELOPER: 'Developer',
  OPERATOR: 'Operator',
  VIEWER: 'Viewer',
};

function landingRoleTable(): { header: string[]; rows: string[][] } {
  const who = partMarkdown('who-can-use-it')
    .map((f) => f.markdown)
    .join('\n\n');
  const table = new Lexer().lex(who).find((t): t is Tokens.Table => t.type === 'table');
  if (table === undefined) throw new Error('no role table in who-can-use-it');
  const cell = (c: Tokens.TableCell) => plainText(c.tokens);
  return { header: table.header.map(cell), rows: table.rows.map((r) => r.map(cell)) };
}

/** The section 15 matrix as a map of row label to the lowest role that has it. */
function matrixMinRoles(): Map<string, Role> {
  const spec = tableUnder(repoFile(SECTION_15), 'Role matrix');
  return new Map(
    spec.rows.map(([label = '', ...cells]) => {
      // Columns run Admin to Viewer; the lowest role with Yes is the last Yes.
      const last = cells.lastIndexOf('Yes');
      if (last < 0) throw new Error(`section 15: row ${label} has no Yes`);
      return [withoutNote(label), ROLE_COLUMNS[last] as Role] as const;
    }),
  );
}

const yesNo = (allowed: boolean) => (allowed ? 'Yes' : 'No');

describe('AC1 build (REQ-WEB-018)', () => {
  it('REQ-WEB-018 WP-1003 AC1 the real page builds with all five parts filled and no placeholder', () => {
    expect(built.problems).toEqual([]);
    for (const part of source.parts) {
      expect(part.blocks.length, part.id).toBeGreaterThan(0);
      expect(partHtml(part.id), part.id).not.toMatch(/still to be written|placeholder/i);
    }
    expect(source.summary).not.toMatch(/placeholder/i);
  });
});

describe('AC2 guide links (REQ-WEB-019, Q-1163)', () => {
  it('REQ-WEB-019 WP-1003 AC2 every link on the page goes into the guide or to a part of the page', () => {
    const hrefs = hrefsOf(page);
    expect(hrefs.length).toBeGreaterThan(10);
    const pages = new Map(guide.map((p) => [p.path, p]));
    for (const href of hrefs) {
      if (href.startsWith('#')) continue;
      // A clip's download link under its content-hashed name (Q-1259), checked against the
      // manifest in the AC6 test.
      if (/^assets\/clips\/[a-z0-9-]+\.[0-9a-f]{12}\.webm$/.test(href)) continue;
      expect(href.startsWith(GUIDE), href).toBe(true);
      const [path = '', anchor] = href.slice(GUIDE.length).split('#');
      const target = pages.get(path);
      expect(target, href).toBeDefined();
      if (anchor !== undefined) expect(target?.anchors, href).toContain(anchor);
    }
  });

  it('REQ-WEB-019 WP-1003 AC2 every use case and every feature links its guide page', () => {
    const paragraphs = (id: string) =>
      [...partHtml(id).matchAll(/<p>([\s\S]*?)<\/p>/g)].map((m) => m[1] ?? '');
    const useCases = paragraphs('use-cases').filter((p) => p.startsWith('<strong>'));
    expect(useCases.length).toBeGreaterThanOrEqual(4);
    expect(useCases.length).toBeLessThanOrEqual(6);
    const features = paragraphs('feature-tour').filter((p) => p.startsWith('<strong>'));
    expect(features.map((p) => /^<strong>([^<]+)<\/strong>/.exec(p)?.[1])).toEqual([
      'Routes.',
      'Mappings and the visual mapper.',
      'Grammars.',
      'Tracking and search.',
      'Acknowledgements.',
      'The MCP server.',
    ]);
    for (const block of [...useCases, ...features]) {
      expect(
        hrefsOf(block).some((h) => h.startsWith(GUIDE)),
        block.slice(0, 60),
      ).toBe(true);
    }
  });

  it('REQ-WEB-019 Q-1163 WP-1003 AC2 get started holds exactly the three guide links', () => {
    expect(hrefsOf(partHtml('get-started'))).toEqual([
      `${GUIDE}getting-started.html`,
      `${GUIDE}starter-kit.html`,
      `${GUIDE}index.html`,
    ]);
  });

  it('Q-1163 WP-1003 AC2 the page offers no sign-up, contact, pricing, trial or download', () => {
    const text = page.replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(
      /\b(?:sign up|sign-up|contact us|pricing|price|free trial|trial|download spur|buy|subscribe)\b/i,
    );
    expect(page).not.toMatch(/<form[\s>]/i);
  });
});

describe('AC3 who can use it (section 15, Q-1163)', () => {
  it('REQ-WEB-019 Q-1163 WP-1003 AC3 the role table names exactly Admin, Developer, Operator and Viewer', () => {
    const table = landingRoleTable();
    expect(table.header).toEqual(ROLE_TABLE_HEADER);
    expect(table.rows.map((r) => r[0])).toEqual(['Admin', 'Developer', 'Operator', 'Viewer']);
    expect(table.rows.map((r) => r[0])).toEqual(ROLE_COLUMNS.map((r) => ROLE_NAMES[r]));
  });

  it('REQ-WEB-004 WP-1003 AC3 each Yes and No equals the console role rules and the section 15 matrix', () => {
    const table = landingRoleTable();
    const caps = readCapabilities();
    const matrix = matrixMinRoles();
    const order = readRoleOrder();
    for (const [column, rule] of Object.entries(COLUMN_RULES)) {
      const consoleMins = rule.capabilities.map((name) => {
        const role = caps.get(name);
        if (role === undefined) throw new Error(`no console capability ${name}`);
        return role;
      });
      const matrixMins = rule.matrix.map((label) => {
        const role = matrix.get(label);
        if (role === undefined) throw new Error(`no section 15 row ${label}`);
        return role;
      });
      // One column sums up rows that all ask for the same role, in the console and in the spec.
      expect(new Set([...consoleMins, ...matrixMins]).size, column).toBe(1);
      const min = lowestOf(consoleMins, order);
      const at = table.header.indexOf(column);
      expect(at, column).toBeGreaterThan(1);
      for (const row of table.rows) {
        const role = ROLE_COLUMNS.find((r) => ROLE_NAMES[r] === row[0]) as Role;
        expect(row[at], `${row[0]}: ${column}`).toBe(yesNo(atLeast(role, min, order)));
      }
    }
  });

  it('REQ-WEB-004 WP-1003 AC3 a changed console permission would fail the table check', () => {
    const caps = readCapabilities();
    const changed = readCapabilities(
      repoFile('packages/ui/src/roles.ts').replace("resend: 'OPERATOR',", "resend: 'DEVELOPER',"),
    );
    expect(changed.get('resend')).toBe('DEVELOPER');
    const rule = COLUMN_RULES['Download payloads, retry and resend'];
    const mins = (rule?.capabilities ?? []).map((name) => changed.get(name));
    expect(new Set(mins).size).toBe(2);
    expect(caps.get('resend')).toBe('OPERATOR');
  });

  it('Q-1163 WP-1003 AC3 the kinds of organisation are the four of the decision, one sentence each', () => {
    const who = partMarkdown('who-can-use-it')
      .map((f) => f.markdown)
      .join('\n\n');
    const list = new Lexer().lex(who).find((t): t is Tokens.List => t.type === 'list');
    expect(list).toBeDefined();
    const items = (list?.items ?? []).map((i) => plainText(i.tokens));
    expect(items.map((i) => /^(.+?) (?:send|turn|collect|run)\b/.exec(i)?.[1])).toEqual([
      'Retailers and buyers',
      'Suppliers and manufacturers',
      'Logistics and fulfilment providers',
      'Integrators and software teams',
    ]);
    for (const item of items) expect(sentencesOf(item), item).toHaveLength(1);
    expect(hrefsOf(partHtml('who-can-use-it'))).toContain(`${GUIDE}admin/access.html`);
  });
});

describe('AC4 no unbacked claim (REQ-WEB-021, Q-1092)', () => {
  it('REQ-WEB-021 WP-1003 AC4 the register parses, with unique ids and texts', () => {
    const register = loadRegister();
    const ids = register.claims.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    const texts = register.claims.map((c) => c.text);
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('REQ-WEB-021 WP-1003 AC4 every sentence on the page has a register entry, and every entry is on the page', () => {
    const register = loadRegister();
    const { sentences, unfinished } = pageSentences();
    expect(unfinished).toEqual([]);
    const registered = new Set(register.claims.map((c) => c.text));
    const missing = sentences.filter((s) => !registered.has(s.text));
    expect(missing.map((s) => `${s.label}: ${s.text}`)).toEqual([]);
    const onPage = new Set(sentences.map((s) => s.text));
    expect(register.claims.filter((c) => !onPage.has(c.text)).map((c) => c.id)).toEqual([]);
  });

  it('REQ-WEB-021 WP-1003 AC4 every backing names a guide anchor in the index, a file or a test that exists', () => {
    const register = loadRegister();
    const problems = register.claims.flatMap((claim) =>
      claim.backing.flatMap((b) => {
        const problem = backingProblem(b);
        return problem === undefined ? [] : [`${claim.id}: ${problem}`];
      }),
    );
    expect(problems).toEqual([]);
  });

  it('REQ-WEB-021 WP-1003 AC4 the register check catches a missing page, anchor, file and test', () => {
    expect(backingProblem({ guide: 'no-such.md' })).toMatch(/no guide page no-such\.md/);
    expect(backingProblem({ guide: 'concepts.md#no-such' })).toMatch(/no anchor #no-such/);
    expect(backingProblem({ guide: 'concepts.md#routes' })).toBeUndefined();
    expect(backingProblem({ code: 'no/such/file.ts' })).toMatch(/no file/);
    expect(
      backingProblem({ test: { file: 'tools/docs-site/test/no-such.test.ts', name: 'x' } }),
    ).toMatch(/no test file/);
    expect(
      backingProblem({
        test: {
          file: 'tools/docs-site/test/landing-content.test.ts',
          name: ['no such', 'test name'].join(' '),
        },
      }),
    ).toMatch(/no test named/);
  });

  it('REQ-WEB-021 WP-1003 AC4 a sentence with no register entry is found', () => {
    expect(sentencesOf('Spur does one thing. It does `two` things! Then three?')).toEqual([
      'Spur does one thing.',
      'It does `two` things!',
      'Then three?',
    ]);
  });

  it('Q-1092 WP-1003 AC4 the wording check passes with no exception, and hosting is described as the code supports it', () => {
    const exceptions = parse(readFileSync(join(landingDir, 'wording-exceptions.yaml'), 'utf8')) as {
      exceptions: unknown[];
    };
    expect(exceptions.exceptions).toEqual([]);
    const text = page.replace(/<[^>]+>/g, ' ');
    expect(text).not.toMatch(/\b(?:as a service|SaaS|production|hosted trial|support plan)\b/i);
    expect(text).toMatch(/laptop/);
    expect(text).toMatch(/your own AWS account/);
  });
});

// ---------------------------------------------------------------------------------------------
// AC5 invented data.

/** Segment tags of the X12 and UN/EDIFACT directories and the EDIFACT message type names. */
const STANDARD_TERMS =
  /\b(?:ISA|IEA|GS|GE|ST|SE|BEG|PO1|N1|UNA|UNB|UNG|UNH|UNT|UNE|UNZ|BGM|DTM|NAD|LIN|QTY|PRI|RFF|ORDERS|ORDRSP|INVOIC|DESADV|CONTRL|APERAK|PRICAT|RECADV|IFTMIN|INVRPT|SLSRPT)\d*\b/;

function landingTexts(): Map<string, string> {
  const texts = new Map<string, string>();
  texts.set('landing.yaml', readFileSync(join(landingDir, 'landing.yaml'), 'utf8'));
  for (const part of source.parts) {
    for (const { label, markdown } of partMarkdown(part.id)) texts.set(label, markdown);
    for (const block of part.blocks) {
      if (block.kind === 'diagram') {
        const file = `assets/${block.diagram.file}`;
        texts.set(file, readFileSync(join(landingDir, file), 'utf8'));
      }
    }
  }
  texts.set('index.html', page);
  // The register repeats each sentence; a real name there fails too.
  texts.set(
    'claims.yaml',
    loadRegister()
      .claims.map((c) => c.text)
      .join('\n'),
  );
  return texts;
}

/** RFC 2606 names: the example second-level domains and the reserved top-level domains. */
const RESERVED_HOST = /(?:^|\.)(?:example\.(?:com|net|org)|example|test|invalid|localhost)$/i;
/**
 * File extensions of names the page links or names. `md`, `ts` and `zip` are also top-level
 * domains, so a name ending in one is a file only when it has two labels and no path follows it
 * (`guide.md`); `files.realcorp.md` and `realcorp.zip/path` are hosts.
 */
const FILE_EXTENSION = /\.(?:html|svg|css|png|webm|json|ya?ml|js|xml|csv|txt)$/i;
const FILE_OR_TLD = /^[^.]+\.(?:md|ts|zip)$/i;
/** RFC 5737 and RFC 3849 documentation ranges. */
const DOC_IPV4 = ['192.0.2.', '198.51.100.', '203.0.113.'];
const DOC_IPV6 = /^2001:0?db8:/i;
/** A template placeholder (`${host}`, `{tenant}`) or a wildcard label names no host itself. */
const PLACEHOLDER = /\$?\{[^}]*\}|\*/g;
const URL_PATTERN = /\b[a-z][a-z0-9+.-]*:\/\/[^\s)"'<>\]]+/gi;
/**
 * A dotted name from its first label, wherever it starts (after a space, `/`, a placeholder or a
 * wildcard), but never from the middle of a longer name or a mail address; and a `/` after it.
 */
const DOTTED_NAME =
  /(?<![\w@-])(?<![\w-]\.)((?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z][a-z0-9-]*[a-z0-9])(?![\w-])(\/?)/gi;

const documentedHost = (host: string): boolean => {
  const ip = host.replace(/^\[|\]$/g, '');
  return RESERVED_HOST.test(host) || DOC_IPV4.some((r) => ip.startsWith(r)) || DOC_IPV6.test(ip);
};

/** Hosts, URLs and addresses that are not reserved for documentation. */
function hostProblems(file: string, content: string): string[] {
  const problems: string[] = [];
  // Only the W3C's XML namespace names (SVG, XLink) are identifiers that are never fetched; a
  // namespace on any other host is checked like any URL.
  let text = content.replace(
    /\sxmlns(?::[\w-]+)?\s*=\s*(?:"https?:\/\/www\.w3\.org\/[^"]*"|'https?:\/\/www\.w3\.org\/[^']*')/g,
    '',
  );
  for (const m of text.matchAll(URL_PATTERN)) {
    const found = m[0].replace(/[.,;:!?]+$/, '');
    const raw = /^[^:]+:\/\/(?:[^/@]*@)?(\[[^\]]*\]|[^/:?#]+)/.exec(found)?.[1] ?? '';
    const host = raw.replace(PLACEHOLDER, '').replace(/^[.-]+/, '');
    if (!documentedHost(host)) {
      problems.push(`${file}: URL "${found}" has a host that is not an RFC 2606 name`);
    }
  }
  text = text.replace(URL_PATTERN, ' ').replace(PLACEHOLDER, ' ');
  for (const m of text.matchAll(DOTTED_NAME)) {
    const name = m[1] ?? '';
    const pathFollows = m[2] === '/';
    if (RESERVED_HOST.test(name) || FILE_EXTENSION.test(name)) continue;
    if (FILE_OR_TLD.test(name) && !pathFollows) continue;
    if (/^\d+(?:\.\d+)+$/.test(name)) continue;
    problems.push(`${file}: host "${name}" is not an RFC 2606 name`);
  }
  for (const m of text.matchAll(/(?<![\d.])(?:\d{1,3}\.){3}\d{1,3}(?![\d.]*\d)/g)) {
    if (!DOC_IPV4.some((r) => m[0].startsWith(r))) {
      problems.push(`${file}: address "${m[0]}" is outside the documentation ranges`);
    }
  }
  for (const m of text.matchAll(/(?<![\w:])[0-9a-f]{0,4}(?::[0-9a-f]{0,4}){2,7}(?![\w:])/gi)) {
    const found = m[0];
    // A time such as 10:30:00 has three groups; an address has a `::`, a hex letter or 5 or more.
    const groups = found.split(':').length;
    if (!found.includes('::') && !/[a-f]/i.test(found) && groups < 5) continue;
    if (!DOC_IPV6.test(found)) {
      problems.push(`${file}: address "${found}" is outside the documentation ranges`);
    }
  }
  return problems;
}

/** What the invented-data scan finds in one text. */
/** Every code-like word in the starter kit's invented sample files, such as an order reference. */
const KIT_SAMPLE_CODES: ReadonlySet<string> = (() => {
  const samples = join(repoRoot, 'packages/starter-kit/samples');
  const codes = new Set<string>();
  for (const folder of readdirSync(samples)) {
    for (const name of readdirSync(join(samples, folder))) {
      const text = readFileSync(join(samples, folder, name), 'utf8');
      for (const m of text.matchAll(/\b[A-Z]{2,}-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g)) codes.add(m[0]);
    }
  }
  return codes;
})();

function inventedDataProblems(file: string, content: string): string[] {
  const problems: string[] = [];
  // Comments in landing.yaml are build notes, not page text.
  const text = file === 'landing.yaml' ? content.replace(/^\s*#.*$/gm, '') : content;
  const prose = text.replace(/<[^>]+>/g, ' ');
  const term = STANDARD_TERMS.exec(prose);
  if (term !== null) problems.push(`${file}: standard term "${term[0]}"`);
  // An X12 transaction set id is three digits; the page names no three-digit number at all.
  for (const m of prose.matchAll(/(?<![\w.#-])\d{3}(?![\w.-])/g)) {
    problems.push(`${file}: three-digit number "${m[0]}"`);
  }
  // Partner codes are the starter kit's invented KIT- codes; a screenshot's alt text may also name
  // a business reference from the kit's sample files (WP-1002b).
  for (const m of prose.matchAll(/\b[A-Z]{2,}-[A-Z0-9]+(?:-[A-Z0-9]+)*\b/g)) {
    if (!m[0].startsWith('KIT-') && !KIT_SAMPLE_CODES.has(m[0])) {
      problems.push(`${file}: partner code "${m[0]}"`);
    }
  }
  for (const m of prose.matchAll(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g)) {
    if (!/\.(?:example|test|invalid)$|@example\.(?:com|net|org)$/.test(m[0])) {
      problems.push(`${file}: mail address "${m[0]}"`);
    }
  }
  problems.push(...hostProblems(file, text));
  // Party ids such as a 13-digit GLN or a 9-digit DUNS number: the page names none.
  for (const m of prose.matchAll(/(?<![\w.:-])\d{8,}(?![\w:-]|\.\d)/g)) {
    problems.push(`${file}: long numeric id "${m[0]}"`);
  }
  if (/\bUNECE\b[^.]*\b(?:directory text|code list entry)\b/.test(prose)) {
    problems.push(`${file}: UNECE directory text`);
  }
  return problems;
}

describe('AC5 invented data (ADR-012, Q-1095)', () => {
  it('ADR-012 Q-1095 WP-1003 AC5 the page and its sources hold no standard term, set id or real partner', () => {
    const problems = [...landingTexts()].flatMap(([file, content]) =>
      inventedDataProblems(file, content),
    );
    expect(problems).toEqual([]);
  });

  it('ADR-012 Q-1095 WP-1003 AC5 the scan catches each kind of finding', () => {
    expect(inventedDataProblems('a.md', 'Send an 850 with a BEG segment.')).toEqual([
      'a.md: standard term "BEG"',
      'a.md: three-digit number "850"',
    ]);
    expect(inventedDataProblems('a.md', 'An INVOIC from ACME-FOODS to buyer@acme.co.uk.')).toEqual([
      'a.md: standard term "INVOIC"',
      'a.md: partner code "ACME-FOODS"',
      'a.md: mail address "buyer@acme.co.uk"',
    ]);
    expect(
      inventedDataProblems(
        'a.md',
        'KIT-NORTH sends to orders@supplier.example in 15 minutes, REQ-free.',
      ),
    ).toEqual([]);
    expect(inventedDataProblems('landing.yaml', '# WP-1003 ISA\ntitle: Spur\n')).toEqual([]);
  });
  it('REQ-WEB-021 WP-1003 AC5 a real host, URL or address fails the scan', () => {
    expect(inventedDataProblems('a.md', 'Files arrive on sftp.acmefoods.com each night.')).toEqual([
      'a.md: host "sftp.acmefoods.com" is not an RFC 2606 name',
    ]);
    expect(
      inventedDataProblems('a.md', 'It posts to https://edi.acmefoods.co.uk/as2 today.'),
    ).toEqual([
      'a.md: URL "https://edi.acmefoods.co.uk/as2" has a host that is not an RFC 2606 name',
    ]);
    expect(inventedDataProblems('a.md', 'Connect to 8.8.8.8 or 2607:f8b0::1 on port 22.')).toEqual([
      'a.md: address "8.8.8.8" is outside the documentation ranges',
      'a.md: address "2607:f8b0::1" is outside the documentation ranges',
    ]);
    expect(
      inventedDataProblems('a.md', 'Its GLN is 5012345678900 and its DUNS 123456789.'),
    ).toEqual(['a.md: long numeric id "5012345678900"', 'a.md: long numeric id "123456789"']);
  });

  /** The findings for one input, each without the file prefix. */
  const findings = (input: string) =>
    inventedDataProblems('a.md', input).map((p) => p.replace(/^a\.md: /, ''));
  const host = (name: string) => `host "${name}" is not an RFC 2606 name`;
  const url = (u: string) => `URL "${u}" has a host that is not an RFC 2606 name`;
  const address = (a: string) => `address "${a}" is outside the documentation ranges`;

  it.each([
    ['sftp.acmefoods.com', [host('sftp.acmefoods.com')]],
    ['https://edi.realcorp.com/as2', [url('https://edi.realcorp.com/as2')]],
    ['93.184.216.34', [address('93.184.216.34')]],
    ['2a00:1450:4009:81f::200e', [address('2a00:1450:4009:81f::200e')]],
    ['realcorp.com/x.html', [host('realcorp.com')]],
    ['https://realcorp.svg', [url('https://realcorp.svg')]],
    ['<svg><a href="http://realcorp.com">x</a></svg>', [url('http://realcorp.com')]],
    ['example.com.realcorp.com', [host('example.com.realcorp.com')]],
    ['realcorp.example.co', [host('realcorp.example.co')]],
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the input under test
    ['${x}.realcorp.com', [host('realcorp.com')]],
    ['{tenant}.realcorp.com', [host('realcorp.com')]],
    ['*.realcorp.com', [host('realcorp.com')]],
    ['docs/realcorp.com', [host('realcorp.com')]],
    ['<svg xmlns:x="https://www.realcorp.com/"/>', [url('https://www.realcorp.com/')]],
    ['<svg xmlns="http://realcorp.com/ns"/>', [url('http://realcorp.com/ns')]],
    ['2001:4860:4860:0:0:0:0:8888', [address('2001:4860:4860:0:0:0:0:8888')]],
    ['files.realcorp.md', [host('files.realcorp.md')]],
    ['realcorp.zip/path', [host('realcorp.zip')]],
    ['https://realcorp.md/guide', [url('https://realcorp.md/guide')]],
  ])('REQ-WEB-021 WP-1003 AC5 the scan flags %s', (input, expected) => {
    expect(findings(input)).toEqual(expected);
  });

  it.each([
    'sftp.example.com',
    '192.0.2.10',
    '2001:db8::1',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a literal placeholder is the input under test
    '${tenant}.example.com',
    '*.supplier.example',
    'docs/guide.md',
    'guide.md, spur-starter-kit.zip and mapping.ts',
    'At 10:30:00 each day.',
    '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"/>',
  ])('REQ-WEB-021 WP-1003 AC5 the scan allows %s', (input) => {
    expect(findings(input)).toEqual([]);
  });

  it('REQ-WEB-021 WP-1003 AC5 RFC 2606 hosts and documentation addresses pass the scan', () => {
    expect(
      inventedDataProblems(
        'a.md',
        [
          'Use sftp.example.com, as2.example.net, example.org, mail.supplier.example,',
          'api.acme.test, host.invalid, files.localhost and https://api.example.com/v1.',
          'Partners sit at 192.0.2.10, 198.51.100.7, 203.0.113.11 and 2001:db8::10.',
          'Read [routes](../docs/concepts.html#routes), getting-started.md and how-it-works.svg.',
          '<svg xmlns="http://www.w3.org/2000/svg"><link href="styles.css"></svg>',
        ].join('\n'),
      ),
    ).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// AC6 and AC7 on the HTML.

describe('AC6 images and clips (REQ-WEB-020)', () => {
  it('REQ-WEB-020 WP-1003 AC6 every image is a manifest shot or the diagram, and no clip is added by hand', () => {
    // A clip's video source is checked below against the manifest's clips, not as an image.
    const images = [
      ...page.matchAll(/<(?:img|source)\b(?![^>]*type="video\/)[^>]*\s(?:src|srcset)="([^"]*)"/g),
    ].map((m) => m[1] ?? '');
    const manifestPath = join(landingDir, 'assets/shots/manifest.json');
    const manifest = existsSync(manifestPath)
      ? (JSON.parse(readFileSync(manifestPath, 'utf8')) as {
          images: { file: string }[];
          clips: { file: string; sha256: string; poster: { file: string } }[];
        })
      : { images: [], clips: [] };
    const allowed = new Set([
      'assets/how-it-works.svg',
      ...manifest.images.map((i) => `assets/${i.file}`),
      ...manifest.clips.map((c) => `assets/${c.poster.file}`),
    ]);
    expect(images).toContain('assets/how-it-works.svg');
    for (const src of images) expect(allowed.has(src), src).toBe(true);
    const videos = [...page.matchAll(/<video\b[\s\S]*?<\/video>/g)];
    expect(videos.length).toBeLessThanOrEqual(Math.min(4, manifest.clips.length));
    // Q-1259: each clip is served under a name carrying the start of its SHA-256.
    const clipFiles = new Set(
      manifest.clips.map(
        (c) => `assets/${c.file.replace(/\.webm$/, `.${c.sha256.slice(0, 12)}.webm`)}`,
      ),
    );
    for (const [video] of videos) {
      const sources = [...video.matchAll(/<source src="([^"]*)" type="video\/webm">/g)];
      expect(sources, video).toHaveLength(1);
      expect(clipFiles.has(sources[0]?.[1] ?? ''), video).toBe(true);
    }
  });
});

/** Link texts that do not say where the link goes. */
const VAGUE_LINK = /^(?:click here|here|this|this page|read more|more|link|learn more|see)$/i;

const linkTexts = (html: string) =>
  [...html.matchAll(/<a\b[^>]*>([\s\S]*?)<\/a>/g)].map((m) =>
    (m[1] ?? '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim(),
  );

describe('AC7 accessibility (REQ-WEB-007)', () => {
  it('REQ-WEB-007 WP-1003 AC7 every link text says where the link goes', () => {
    const texts = linkTexts(page);
    expect(texts.length).toBeGreaterThan(10);
    for (const text of texts) {
      expect(text.length, text).toBeGreaterThan(2);
      expect(VAGUE_LINK.test(text), text).toBe(false);
      expect(text).not.toMatch(/click here/i);
    }
  });

  it('REQ-WEB-007 WP-1003 AC7 the link text check catches vague text', () => {
    const texts = linkTexts('<a href="x">click here</a> <a href="y"><code>Read more</code></a>');
    expect(texts.map((t) => VAGUE_LINK.test(t))).toEqual([true, true]);
  });

  it('REQ-WEB-007 WP-1003 AC7 heading levels do not skip', () => {
    const levels = [...page.matchAll(/<h([1-6])[\s>]/g)].map((m) => Number(m[1]));
    expect(levels[0]).toBe(1);
    for (let i = 1; i < levels.length; i += 1) {
      expect((levels[i] ?? 0) - (levels[i - 1] ?? 0)).toBeLessThanOrEqual(1);
    }
  });

  it('REQ-WEB-007 WP-1003 AC7 the diagram has a title, a desc and a text list that says the same', () => {
    const svg = readFileSync(join(landingDir, 'assets/how-it-works.svg'), 'utf8');
    const { title, desc } = svgTitleDesc(svg);
    expect(title).toBeTruthy();
    expect(desc).toBeTruthy();
    expect(svg).toMatch(/<svg\b[^>]*\srole="img"/);
    expect(svg).toMatch(/aria-labelledby="[^"]+ [^"]+"/);
    expect(svg).toMatch(/prefers-color-scheme: dark/);
    expect(svg).not.toMatch(/@font-face|font-family="[^"]*[A-Z][a-z]+ [A-Z]/);
    const html = partHtml('how-it-works');
    const diagramAt = html.indexOf('<figure class="diagram">');
    const listAt = html.indexOf('<ol>', diagramAt);
    expect(diagramAt).toBeGreaterThan(0);
    expect(listAt).toBeGreaterThan(diagramAt);
    const list = html
      .slice(listAt, html.indexOf('</ol>', listAt))
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .toLowerCase();
    const labels = [...svg.matchAll(/<text\b[^>]*>([^<]+)<\/text>/g)].map((m) =>
      (m[1] ?? '').trim().toLowerCase(),
    );
    expect(labels.length).toBeGreaterThanOrEqual(6);
    for (const label of labels) expect(list, label).toContain(label);
  });

  it('REQ-WEB-007 Q-1161 WP-1003 AC7 every clip on the page has steps tied to it, and a poster for reduced motion', () => {
    for (const m of page.matchAll(/<figure class="clip">([\s\S]*?)<\/figure>/g)) {
      const figure = m[1] ?? '';
      const id = /aria-describedby="([^"]+)"/.exec(figure)?.[1];
      expect(id).toBeDefined();
      expect(figure).toContain(`<ol class="clip-steps" id="${id}">`);
      expect(figure).toMatch(/<img class="clip-poster"/);
    }
  });
});
