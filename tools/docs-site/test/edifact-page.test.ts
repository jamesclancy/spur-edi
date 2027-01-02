// WP-919b: the UN/EDIFACT page leads with the console flow. The console steps name the labels of
// the console's own sources; the command line route is one short section at the end; the reference
// content and the anchors other pages and the console link to stay. The command line steps
// themselves run in grammars.test.ts and edifact-walkthrough.int.test.ts.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Lexer, type Token, type Tokens } from 'marked';
import { describe, expect, it } from 'vitest';
import { resolveRelative } from '../src/render.ts';
import { buildSite } from '../src/site.ts';
import { slugify } from '../src/slug.ts';
import {
  EDIFACT_FIELDS_SOURCE,
  holdsText,
  NEW_GRAMMAR_SOURCE,
  SAVE_LISTS_SOURCE,
} from './grammars-sources.ts';
import { plainText, section } from './guide-sources.ts';
import { repoFile } from './integrate-sources.ts';

// Not walkthrough.ts: it loads the importer, which these checks of the page text do not need.
const REPO = fileURLToPath(new URL('../../../', import.meta.url));
const edifact = readFileSync(join(REPO, 'docs/guide/grammars/edifact.md'), 'utf8');
const tokens = new Lexer().lex(edifact);
const headings = tokens.filter((t): t is Tokens.Heading => t.type === 'heading');
const top = headings.filter((h) => h.depth === 2).map((h) => h.text);

export const CONSOLE_STEPS = [
  'Step 1: download a directory release',
  'Step 2: import the directory in the console',
  'Step 3: check and publish the grammar',
  'Step 4: add the partner and its channels',
  'Step 5: map the message to JSON',
  'Step 6: route the message',
  'Step 7: drop a message and follow it',
];
export const READS = 'What Spur reads from a download';
export const BY_HAND = 'Doing it by hand from the command line';

const PARSE_SAMPLE_SOURCE = 'apps/web/src/components/grammars/parse-sample.tsx';
const PUBLISH_GRAMMAR_SOURCE = 'apps/web/src/components/grammars/publish-grammar.tsx';
const MAPPING_STUDIO_SOURCE = 'apps/web/src/components/mappings/mapping-studio.tsx';
const NEW_MAPPING_SOURCE = 'apps/web/src/components/mappings/new-mapping.tsx';
const TEST_CASE_SOURCE = 'apps/web/src/components/mappings/test-case-dialog.tsx';
const PUBLISH_MAPPING_SOURCE = 'apps/web/src/components/mappings/publish-mapping.tsx';
const NAV_SOURCE = 'apps/web/src/lib/nav.ts';
const HELP_LINKS_SOURCE = 'apps/web/src/lib/help-links.ts';

/** The page's text from one `##` heading to the next. */
const text = (heading: string) => plainText(section(edifact, heading));

/** Every code block of a token list, nested ones too. */
function codeBlocks(list: readonly Token[]): Tokens.Code[] {
  return list.flatMap((t) => {
    if (t.type === 'code') return [t as Tokens.Code];
    if (t.type === 'list') return (t as Tokens.List).items.flatMap((i) => codeBlocks(i.tokens));
    return [];
  });
}

describe('WP-919b AC1 the page leads with the console flow', () => {
  it('WP-919b AC1 REQ-WEB-011 the numbered console steps come first, in order, after Before you start', () => {
    expect(top.slice(0, CONSOLE_STEPS.length + 1)).toEqual(['Before you start', ...CONSOLE_STEPS]);
    expect(top.at(-1)).toBe(BY_HAND);
  });

  it('WP-919b AC1 REQ-WEB-011 the import step names the dialog labels', () => {
    const step = text(CONSOLE_STEPS[1] as string);
    for (const label of ['New grammar', 'Start from', 'Create draft', 'Open the draft']) {
      expect(holdsText(NEW_GRAMMAR_SOURCE, label), label).toBe(true);
      expect(step, label).toContain(label);
    }
    for (const label of ['UN/EDIFACT directory files', 'Search messages', 'Message type']) {
      expect(holdsText(EDIFACT_FIELDS_SOURCE, label), label).toBe(true);
      expect(step, label).toContain(label);
    }
    expect(holdsText(SAVE_LISTS_SOURCE, 'Save code lists')).toBe(true);
    expect(step).toContain('Save code lists');
    expect(step).toContain('Config > Grammars');
  });

  it('WP-919b AC1 the publish step names the grammar editor labels', () => {
    const step = text(CONSOLE_STEPS[2] as string);
    for (const label of ['Parse sample', 'Sample file']) {
      expect(holdsText(PARSE_SAMPLE_SOURCE, label), label).toBe(true);
      expect(step, label).toContain(label);
    }
    expect(repoFile(PARSE_SAMPLE_SOURCE)).toContain("'Upload and parse'");
    expect(step).toContain('Upload and parse');
    expect(repoFile(PUBLISH_GRAMMAR_SOURCE)).toContain('Publish version {grammar.version}');
    expect(step).toContain('Publish version 1');
  });

  it('WP-919b AC1 REQ-CL-002 the mapping step names the studio, test case and publish labels', () => {
    const step = text(CONSOLE_STEPS[4] as string);
    const labels: [string, string][] = [
      [NEW_MAPPING_SOURCE, 'New mapping'],
      [NEW_MAPPING_SOURCE, 'Create draft'],
      [MAPPING_STUDIO_SOURCE, 'Save draft'],
      [MAPPING_STUDIO_SOURCE, 'Run tests'],
      [TEST_CASE_SOURCE, 'Add test case'],
      [TEST_CASE_SOURCE, 'Input file'],
      [TEST_CASE_SOURCE, 'Expected output file'],
      [TEST_CASE_SOURCE, 'Context fixture (JSON)'],
      [TEST_CASE_SOURCE, 'Save test case'],
    ];
    for (const [file, label] of labels) {
      expect(holdsText(file, label), label).toBe(true);
      expect(step, label).toContain(label);
    }
    expect(repoFile(MAPPING_STUDIO_SOURCE)).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: the studio's template, read as text
      'Tests ran: ${r.passed} passed, ${r.failed} failed.',
    );
    expect(step).toContain('Tests ran: 1 passed, 0 failed.');
    expect(repoFile(PUBLISH_MAPPING_SOURCE)).toContain('Publish version {draft.version}');
    expect(step).toContain('Publish version 1');
  });

  it('WP-919b AC1 every console screen the steps name is a screen of the navigation', () => {
    const nav = repoFile(NAV_SOURCE);
    const titles = new Set([...nav.matchAll(/title: '([^']+)'/g)].map((m) => m[1] as string));
    const steps = CONSOLE_STEPS.map(text).join('\n');
    const named = [...steps.matchAll(/\b(Config|Admin) > ([A-Z][a-z]+(?: [a-z]+)*)/g)];
    expect(named.length).toBeGreaterThanOrEqual(6);
    for (const m of named) expect(titles, m[0]).toContain(m[2]);
    for (const screen of ['Runs', 'Documents', 'Outbound', 'Trace']) {
      expect(titles).toContain(screen);
      expect(text(CONSOLE_STEPS[6] as string), screen).toContain(screen);
    }
  });
});

describe('WP-919b AC2 the command line route is a short section at the end', () => {
  it('WP-919b AC2 every command is in the last section', () => {
    const at = tokens.findIndex(
      (t) => t.type === 'heading' && (t as Tokens.Heading).text === BY_HAND,
    );
    expect(at).toBeGreaterThan(0);
    const before = codeBlocks(tokens.slice(0, at));
    expect(before.filter((b) => b.lang === 'sh').map((b) => b.text)).toEqual([]);
    for (const block of before) {
      expect(block.text, block.lang).not.toMatch(/^(pnpm|node|spur|SPUR_)\b/m);
    }
    expect(codeBlocks(section(edifact, BY_HAND)).filter((b) => b.lang === 'sh').length).toBe(4);
  });

  it('WP-919b AC2 the section holds well under half of the page', () => {
    const all = plainText(tokens).length;
    const byHand = text(BY_HAND).length;
    expect(byHand / all).toBeLessThan(0.3);
  });
});

describe('WP-919b AC3 no content readers need is lost', () => {
  it('WP-919b AC3 Q-1095 what Spur reads from a download stays, after the console steps', () => {
    expect(top.indexOf(READS)).toBeGreaterThan(top.indexOf(CONSOLE_STEPS.at(-1) as string));
    for (const heading of [
      'What Spur looks for',
      'When a file is missing or ambiguous',
      'Service files a release lacks',
      'Skipped messages',
      'Why Spur ships no directory',
    ]) {
      expect(text(heading).length, heading).toBeGreaterThan(200);
    }
    expect(text('Service files a release lacks')).toMatch(/PART4_D\.ZIP.*UNSL\.ZIP/s);
  });

  it('WP-919b AC3 the command line section keeps the pack, the lookup, the tenant import and the mapping test', () => {
    const byHand = section(edifact, BY_HAND);
    const subs = byHand
      .filter((t): t is Tokens.Heading => t.type === 'heading' && t.depth === 3)
      .map((h) => h.text);
    expect(subs).toEqual([
      'Generate a pack',
      'Where Spur looks for a pack',
      'Bring the grammar into a tenant',
      'Test the mapping on your machine',
    ]);
    const all = plainText(byHand);
    expect(all).toContain('docs/guide/grammars/pack-to-bundle.ts');
    expect(all).toContain('fetch-import');
  });
});

describe('WP-919b AC4 links, anchors and the nav', () => {
  const guide = join(REPO, 'docs/guide');
  const build = buildSite(guide);
  const page = build.index.pages.find((p) => p.path === 'grammars/edifact.html');

  it('WP-919b AC4 REQ-WEB-011 the console help link opens the import step', () => {
    const help = repoFile(HELP_LINKS_SOURCE);
    const entry = /edifactImport: \{[^}]*anchor: '([^']+)'/s.exec(help);
    expect(entry?.[1]).toBe(slugify(CONSOLE_STEPS[1] as string));
    expect(page?.anchors).toContain(entry?.[1]);
  });

  it('WP-919b AC4 the page builds with no problem and stays in the nav', () => {
    expect(build.problems).toEqual([]);
    expect(page?.title).toBe('UN/EDIFACT directories');
    expect(readFileSync(join(guide, 'nav.yaml'), 'utf8')).toContain('grammars/edifact.md');
  });

  it('WP-919b AC4 every link into the page from another guide page names one of its anchors', () => {
    const links: { from: string; anchor: string }[] = [];
    for (const source of build.index.pages.map((p) => p.source)) {
      if (source === 'grammars/edifact.md') continue;
      const markdown = readFileSync(join(guide, source), 'utf8');
      for (const m of markdown.matchAll(/\]\(([^)\s#]*edifact\.md)#([^)\s]+)\)/g)) {
        if (resolveRelative(source, m[1] as string) !== 'grammars/edifact.md') continue;
        links.push({ from: source, anchor: m[2] as string });
      }
    }
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(page?.anchors, link.from).toContain(link.anchor);
  });
});

describe('WP-919b AC5 reader wording only', () => {
  it('WP-919b AC5 no work package, question or change request ids, build notes or planned wording', () => {
    expect(edifact).not.toMatch(/\b(?:WP|Q|CR|REQ|ADR)-\d/);
    expect(edifact).not.toMatch(/\bplanned\b|\bTODO\b|\bSPEC-Q\b|not yet built|coming soon/i);
    expect(edifact).toMatch(/invented/);
  });
});
