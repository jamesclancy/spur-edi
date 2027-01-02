// WP-919: the getting-grammars pages (docs/guide/grammars). The UN/EDIFACT walkthrough's command-line
// steps run as the page prints them over the importer's invented test directory and compare their
// output with the page's; the console steps are checked against the dialog's own labels; the pack
// folders and lookup order are the code's. The database and local worker part of the walkthrough
// is edifact-walkthrough.int.test.ts.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { readBundleArchive } from '@spur/domain';
import {
  directoryPackRoots,
  EDIFACT_PACKS_ENV,
  OWN_PACKS_ROOT,
  PACK_MANIFEST,
} from '@spur/grammar-packs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildSite } from '../src/site.ts';
import {
  EDIFACT_FIELDS_SOURCE,
  EDIFACT_LIB_SOURCE,
  GRAMMAR_LIST_SOURCE,
  gateOf,
  holdsText,
  IMPORT_CLI_SOURCE,
  IMPORTER_PACKAGE,
  listLabels,
  NEW_GRAMMAR_SOURCE,
  plainTemplate,
  SAVE_LISTS_SOURCE,
  textTable,
  usageOptions,
  X12_CLI_SOURCE,
} from './grammars-sources.ts';
import { plainText, readConfigUsage, section, tableColumn } from './guide-sources.ts';
import { repoFile } from './integrate-sources.ts';
import { pageCodeProblems } from './recipes/recipe.ts';
import {
  blocks,
  commandLine,
  GRAMMARS_DIR,
  localise,
  type Ran,
  REPO,
  readPage,
  runImport,
  runNodeLine,
  type WalkthroughDirs,
  writeInventedDownload,
} from './walkthrough.ts';

const index = readPage('index.md');
const x12 = readPage('x12.md');
const edifact = readPage('edifact.md');
const guideDir = join(REPO, 'docs/guide');
const PAGES = { 'index.md': index, 'x12.md': x12, 'edifact.md': edifact };

const temps: string[] = [];
const tempDir = (prefix: string) => {
  const dir = mkdtempSync(join(tmpdir(), `docs-grammars-${prefix}-`));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const CLI_PACK = 'Generate a pack';
const CLI_TENANT = 'Bring the grammar into a tenant';
const MAPPING_TEST = 'Test the mapping on your machine';

/** The page's output block right after a command, as a reader sees it. */
const outputOf = (heading: string, at = 0) => (blocks(edifact, heading, 'text')[at] ?? '').trim();

describe('WP-919 the UN/EDIFACT walkthrough on the command line', () => {
  let dirs: WalkthroughDirs;
  let imported: Ran;

  beforeAll(() => {
    dirs = writeInventedDownload(tempDir('walk'));
    imported = runImport(
      commandLine(edifact, CLI_PACK, 'pnpm --filter @spur/edifact-importer run import -- --source'),
      dirs,
    );
  });

  it('WP-919 AC1 REQ-GRM-011 the import command generates the pack and prints what the page prints', () => {
    expect(imported.stderr).not.toMatch(/Error|Usage/);
    expect(imported.status).toBe(0);
    const [first] = imported.stdout.split('\n');
    expect(first).toBe(localise(outputOf(CLI_PACK), dirs));
    expect(readFileSync(join(dirs.packs, 'D96A', PACK_MANIFEST), 'utf8')).toContain('ZZTEST_D96A');
  });

  it('WP-919 AC1 REQ-GRM-021 spur mapping test resolves the grammar from the pack the variable names', () => {
    const line = commandLine(edifact, MAPPING_TEST, `${EDIFACT_PACKS_ENV}=`);
    const ran = runNodeLine(line, dirs);
    expect(ran.stderr).toBe('');
    expect(ran.status).toBe(0);
    expect(ran.stdout.trim()).toBe(outputOf(MAPPING_TEST));
  });

  // A D96A pack in the repository's own folder would be found, so the check is skipped, visibly,
  // in a checkout that holds one.
  const ownPack = readable(join(OWN_PACKS_ROOT, 'D96A', PACK_MANIFEST));
  it.skipIf(ownPack)(
    'WP-919 AC1 without a pack the mapping test stops and says how to generate one, as the page says (skipped when packages/grammar-packs/edifact/D96A holds a pack)',
    () => {
      const line = commandLine(edifact, MAPPING_TEST, `${EDIFACT_PACKS_ENV}=`);
      const bare = line.replace(/^\S+=\S+ /, '');
      const ran = runNodeLine(bare, dirs, REPO);
      expect(ran.status).toBe(2);
      expect(ran.stderr).toContain('needs the UN/EDIFACT D96A pack');
      const text = plainText(section(edifact, MAPPING_TEST));
      expect(text).toContain('exits with 2');
      expect(text).toContain('needs the UN/EDIFACT D96A pack');
    },
  );

  it('WP-919 AC1 the bundle script writes a bundle the import reads: the draft grammar and its code lists', () => {
    const line = commandLine(edifact, CLI_TENANT, 'node docs/guide/grammars/pack-to-bundle.ts');
    const ran = runNodeLine(line, dirs, dirs.root);
    expect(ran.stderr).toBe('');
    expect(ran.status).toBe(0);
    expect(ran.stdout.trim()).toBe(localise(outputOf(CLI_TENANT), dirs));
    const out = line.split(/\s+/).at(-1) as string;
    const read = readBundleArchive(readFileSync(join(dirs.root, out)));
    if (!read.ok) throw new Error(read.message);
    expect(read.manifest.scope).toBe('selected');
    expect(read.content.grammars).toMatchObject([
      { code: 'edifact/ZZTEST_D96A/1', status: 'draft', messageType: 'ZZTEST_D96A' },
    ]);
    const pack = JSON.parse(readFileSync(join(dirs.packs, 'D96A', 'ZZTEST_D96A.json'), 'utf8'));
    expect(read.content.grammars[0]?.body).toEqual(pack);
    const codes = read.content.codeLists.map((l) => l.code);
    expect(codes.length).toBeGreaterThan(0);
    expect(new Set(codes)).toEqual(new Set(codesIn(pack.records)));
    for (const list of read.content.codeLists) {
      expect(Object.keys(list).sort()).toEqual(['code', 'columns', 'entries', 'name']);
    }
  });

  it('WP-919 AC1 the bundle script refuses a folder without the message and prints its usage without arguments', () => {
    const usage = runNodeLine('node docs/guide/grammars/pack-to-bundle.ts', dirs, dirs.root);
    expect(usage.status).toBe(2);
    expect(usage.stderr).toMatch(/^Usage: node pack-to-bundle\.ts/);
    const wrong = join(dirs.root, 'not-edifact');
    writeFileSync(`${wrong}.json`, JSON.stringify({ editype: 'json', messageType: 'not-edifact' }));
    const refused = runNodeLine(
      `node docs/guide/grammars/pack-to-bundle.ts ${dirs.root} not-edifact x.zip`,
      dirs,
      dirs.root,
    );
    expect(refused.status).toBe(1);
  });

  it('WP-919 AC1 the page shows the bundle script and the walkthrough mapping as they are', () => {
    const files = new Map<string, string>();
    // WP-919b: the bundle script is named on the page, not shown; its output is checked above.
    for (const file of [
      'widget-mapping/mapping.ts',
      'widget-mapping/cases/widgetco/input.edi',
      'widget-mapping/cases/widgetco/ctx.json',
      'widget-mapping/cases/widgetco/expected.json',
    ]) {
      files.set(file, readFileSync(join(GRAMMARS_DIR, file), 'utf8'));
    }
    expect(pageCodeProblems(edifact, files)).toEqual([]);
  });

  it('WP-919 AC1 the bundle goes in with spur config diff and push, as their usage says', () => {
    const usage = readConfigUsage();
    const lines = blocks(edifact, CLI_TENANT, 'sh').flatMap((b) => b.split('\n'));
    const config = lines.filter((l) => l.startsWith('spur config '));
    expect(config.map((l) => l.split(' ')[2])).toEqual(['diff', 'push']);
    expect(usage).toContain('spur config diff [--api <url>] <file.zip>');
    expect(usage).toContain('--expect-hash <hash>');
    expect(config[1]).toContain('--expect-hash');
  });
});

describe('WP-919 the commands, the variable and the lookup order', () => {
  it('WP-919 AC3 REQ-GRM-021 the lookup order is the package folder first, then the variable', () => {
    const roots = directoryPackRoots({ [EDIFACT_PACKS_ENV]: '/packs' });
    expect(roots).toEqual([OWN_PACKS_ROOT, '/packs']);
    expect(directoryPackRoots({})).toEqual([OWN_PACKS_ROOT]);
    const own = `${relative(REPO, OWN_PACKS_ROOT)}/<release>/`;
    expect(own).toBe('packages/grammar-packs/edifact/<release>/');
    const text = plainText(section(edifact, 'Where Spur looks for a pack'));
    const first = text.indexOf(own);
    const second = text.indexOf(`$${EDIFACT_PACKS_ENV}/<release>/`);
    expect(first).toBeGreaterThan(-1);
    expect(second).toBeGreaterThan(first);
    // The importer writes to the same folder by default.
    expect(repoFile(IMPORT_CLI_SOURCE)).toContain("'packages/grammar-packs/edifact'");
  });

  it('WP-919 AC3 the importer scripts and options on the page are the importer usage text', () => {
    const usage = plainTemplate(IMPORT_CLI_SOURCE, 'USAGE');
    const options = new Set(usageOptions(usage));
    const scripts = JSON.parse(repoFile(IMPORTER_PACKAGE)).scripts as Record<string, string>;
    const lines = blocks(edifact, CLI_PACK, 'sh').flatMap((b) => b.split('\n'));
    const used = lines.filter((l) => l.startsWith('pnpm --filter @spur/edifact-importer'));
    expect(used.length).toBeGreaterThanOrEqual(2);
    for (const line of used) {
      const words = line.split(/\s+/);
      const script = words[3] === 'run' ? words[4] : words[3];
      expect(Object.keys(scripts), line).toContain(script);
      for (const flag of words.filter(
        (w) => w.startsWith('--') && w !== '--filter' && w !== '--',
      )) {
        if (script === 'import') expect([...options, '--help'], line).toContain(flag);
        else expect(flag, line).toBe('--release');
      }
    }
    const text = plainText(section(edifact, CLI_PACK));
    for (const flag of options) expect(text, flag).toContain(flag);
  });
});

describe('WP-919 the browser path as the dialog labels it', () => {
  const browser = plainText(section(edifact, 'Step 2: import the directory in the console'));

  it('WP-919 AC2 REQ-WEB-011 the step names are the dialog labels', () => {
    const modes = listLabels(NEW_GRAMMAR_SOURCE, 'MODES');
    expect(modes).toContain('Import a UN/EDIFACT directory');
    expect(browser).toContain('Import a UN/EDIFACT directory');
    for (const label of [
      'New grammar',
      'Start from',
      'Create draft',
      'Open the existing grammar',
    ]) {
      expect(holdsText(NEW_GRAMMAR_SOURCE, label), label).toBe(true);
      expect(browser, label).toContain(label);
    }
    for (const label of [
      'UN/EDIFACT directory files',
      'Files needed',
      'Add files',
      'Use this choice',
      'Search messages',
      'Message type',
    ]) {
      expect(holdsText(EDIFACT_FIELDS_SOURCE, label), label).toBe(true);
      expect(browser, label).toContain(label);
    }
    expect(holdsText(NEW_GRAMMAR_SOURCE, 'Open the draft')).toBe(true);
    expect(browser).toContain('Open the draft');
  });

  it('WP-919 AC2 REQ-CL-001 the code list step names the button and the keep, replace and skip choices', () => {
    expect(repoFile(SAVE_LISTS_SOURCE)).toContain("Also save {plural(lists.length, 'code list'");
    expect(browser).toContain('Also save');
    for (const choice of listLabels(SAVE_LISTS_SOURCE, 'CHOICES')) {
      expect(browser, choice).toContain(choice);
    }
  });

  it('WP-919 AC2 the ignored program and the role names are the dialog texts', () => {
    const ignored = textTable(EDIFACT_LIB_SOURCE, 'IGNORED');
    expect(browser).toContain(`PKUNZIP.EXE: ${ignored.get('program')}`);
    const roles = textTable(EDIFACT_LIB_SOURCE, 'ROLE_LABEL');
    const table = plainText(section(edifact, 'What Spur looks for'));
    for (const role of ['segments', 'composites', 'elements', 'messageDirectory', 'messages']) {
      expect(table, role).toContain(roles.get(role) as string);
    }
    for (const role of ['codes', 'syntaxRules', 'serviceCodes']) {
      expect(table, role).toContain(roles.get(role) as string);
    }
  });

  it('WP-919 AC2 REQ-WEB-011 only a Developer or an Admin sees New grammar', () => {
    expect(gateOf(GRAMMAR_LIST_SOURCE, 'NewGrammar')).toBe('editGrammar');
    expect(repoFile('packages/ui/src/roles.ts')).toContain("editGrammar: 'DEVELOPER'");
    expect(plainText(section(edifact, 'Before you start'))).toMatch(/Developer or Admin/);
  });

  it('WP-919 AC2 an archived grammar of the message type does not block the import', () => {
    const lib = repoFile(EDIFACT_LIB_SOURCE);
    expect(lib).toContain('g.archivedAt == null');
    expect(browser).toMatch(/archived grammar does not count/);
  });
});

describe('WP-919 the X12 page', () => {
  it('WP-919 AC5 REQ-GRM-020 the page template imports with spur grammar import-x12 as the page prints', () => {
    const dir = tempDir('x12');
    const [template] = blocks(x12, 'Write the template', 'json');
    if (template === undefined) throw new Error('x12.md: no template');
    writeFileSync(join(dir, 'zz-demo-order.json'), template);
    const line = commandLine(x12, 'Import on the command line', 'node apps/cli/src/bin.ts grammar');
    const words = line.split(/\s+/);
    const ran = runNodeLine(line, { root: dir, download: dir, packs: dir }, dir);
    expect(ran.stderr).toBe('');
    expect(ran.status).toBe(0);
    const out = join(dir, words[words.indexOf('--out') + 1] as string);
    const printed = (blocks(x12, 'Import on the command line', 'text')[0] ?? '').trim();
    expect(ran.stdout.trim()).toBe(printed.replace('/home/you', dir));
    expect(readFileSync(out, 'utf8')).toMatch(/^messageType: "?ZZ_DEMO_ORDER"?$/m);
  });

  it('WP-919 AC5 ADR-012 the X12 examples use only the invented ZZ_DEMO_ORDER with Z segments', () => {
    const [template] = blocks(x12, 'Write the template', 'json');
    const parsed = JSON.parse(template as string) as {
      messageType: string;
      transactionSet: string;
      segments: Record<string, unknown>;
    };
    expect(parsed.messageType).toBe('ZZ_DEMO_ORDER');
    expect(parsed.transactionSet).toMatch(/^ZZ/);
    for (const id of Object.keys(parsed.segments)) expect(id).toMatch(/^Z/);
    // Every message type the page names is the invented one; the rest are the template's loops.
    const loops = (template as string).match(/"loop": "(\w+)"/g)?.map((l) => l.slice(9, -1)) ?? [];
    for (const m of x12.matchAll(/\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/g)) {
      expect(['ZZ_DEMO_ORDER', ...loops]).toContain(m[0]);
    }
  });

  it('WP-919 AC5 the exit codes are the command usage text', () => {
    const usage = plainTemplate(X12_CLI_SOURCE, 'GRAMMAR_USAGE');
    const codes = /Exit codes: 0 ([^,]+), 1 (.+?),\n2 /.exec(usage);
    expect(codes).not.toBeNull();
    const tokens = section(x12, 'Import on the command line');
    expect(tableColumn(tokens, 0)).toEqual(['0', '1', '2']);
    expect(plainText(tokens)).toContain('row, field and message');
  });

  it('WP-919 AC5 the console import names the dialog labels', () => {
    const text = plainText(section(x12, 'Import in the console'));
    expect(listLabels(NEW_GRAMMAR_SOURCE, 'MODES')).toContain('Import an X12 template');
    for (const label of ['Import an X12 template', 'X12 template (JSON)', 'Create draft']) {
      expect(text, label).toContain(label);
    }
    const lists = plainText(section(x12, "Save the template's code lists"));
    expect(lists).toContain('Also save');
    expect(lists).toContain('Open the draft');
    expect(holdsText(NEW_GRAMMAR_SOURCE, 'X12 template (JSON)')).toBe(true);
  });
});

describe('WP-919 clean room and the published pages', () => {
  it('WP-919 AC4 Q-1095 every directory message type on the pages is invented', () => {
    for (const [name, text] of Object.entries(PAGES)) {
      for (const m of text.matchAll(/\b([A-Z0-9]{6})(?:_D\d{2}[A-Z]|:D:\d{2}[A-Z])/g)) {
        expect(m[1], name).toMatch(/^ZZ/);
      }
    }
  });

  it('WP-919 AC4 the walkthrough files hold no UNECE text: only the invented message and fixtures', () => {
    const input = readFileSync(
      join(GRAMMARS_DIR, 'widget-mapping/cases/widgetco/input.edi'),
      'utf8',
    );
    const tags = [...input.matchAll(/(?:^|')([A-Z]{3})\+/g)].map((m) => m[1]);
    expect(new Set(tags)).toEqual(new Set(['UNB', 'UNH', 'WGT', 'NTE', 'UNS', 'UNT', 'UNZ']));
    expect(edifact).toMatch(/invented/);
  });

  it('WP-919 AC6 the three pages are published, with no build problem', () => {
    const build = buildSite(guideDir);
    expect(build.problems).toEqual([]);
    for (const page of Object.keys(PAGES)) {
      expect(build.files.has(`grammars/${page.replace('.md', '.html')}`), page).toBe(true);
      expect(PAGES[page as keyof typeof PAGES]).not.toMatch(/^---\n/);
    }
  });

  it('WP-919 deliverable 1 the index covers samples, tenant and shared grammars, versions, overlays and code lists', () => {
    for (const heading of [
      'Samples',
      'Tenant grammars and shared packs',
      'Drafts, versions and publishing',
      'Overlays for a partner',
      'Documentation in a grammar',
      'Code lists',
    ]) {
      expect(plainText(section(index, heading)).length, heading).toBeGreaterThan(100);
    }
  });
});

function readable(path: string): boolean {
  try {
    readFileSync(path);
    return true;
  } catch {
    return false;
  }
}

/** Every code list a grammar's fields name. */
function codesIn(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(codesIn);
  if (value === null || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([k, v]) =>
    k === 'codes' && typeof v === 'string' ? [v] : codesIn(v),
  );
}
