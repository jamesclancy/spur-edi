// WP-905: the channel guide. Ties the pages under docs/guide/channels to the channel registry, to
// the generated reference anchors (WP-903) and to the real filename template code (REQ-CH-001),
// and scans the examples for reserved host names, documentation addresses and invented
// credentials.
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { FILENAME_PLACEHOLDERS, renderFilename } from '@spur/channels';
import { isSpurError } from '@spur/domain';
import { createFormRegistry } from '@spur/form-schemas/registry';
import { buildLocalChannelRegistry } from '@spur/worker/local';
import { afterAll, describe, expect, it } from 'vitest';
import { channelAnchor } from '../src/reference/generate.ts';
import { resolveRelative } from '../src/render.ts';
import { buildSite } from '../src/site.ts';
import {
  exampleProblems,
  type GuidePage,
  headingAnchors,
  isDocumentationAddress,
  isReservedHostName,
  linkTargets,
  readChannelPages,
  sectionText,
  settingsExamples,
  tableRows,
  twinClaimProblems,
} from './channels/guide.ts';

const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const temps: string[] = [];
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const registry = createFormRegistry();
const pages = readChannelPages(guideDir);
const site = buildSite(guideDir);
const index = pages.find((p) => p.path === 'channels/index.md') ?? { path: '', text: '' };

/** Section 11 types table, including `sftp-server`, which has no adapter in the registry. */
const SECTION_11_TYPES = [
  's3',
  'localdir',
  'sftp',
  'sftp-server',
  'ftp',
  'ftps',
  'http-in',
  'http-out',
  'smtp',
  'imap',
  'pop3',
  'ses-in',
  'as2',
  'database',
];

/** The guide page and section text of a channel type: the heading anchored `{#<type>}`. */
function typeSection(type: string): { page: GuidePage; text: string } | undefined {
  for (const page of pages) {
    if (page.path === 'channels/index.md') continue;
    const text = sectionText(page.text, type);
    if (text !== undefined) return { page, text };
  }
  return undefined;
}

/** Link targets of a section, resolved to a guide path and anchor. */
function resolvedLinks(page: GuidePage, text: string): { path: string; anchor?: string }[] {
  return linkTargets(text)
    .filter((t) => !/^[a-z]+:/i.test(t))
    .map((target) => {
      const [rel = '', anchor] = target.split('#');
      const path = rel === '' ? page.path : (resolveRelative(page.path, rel) ?? rel);
      return anchor === undefined ? { path } : { path, anchor };
    });
}

describe('WP-905 every channel type has a guide section', () => {
  it('WP-905 AC1 REQ-CH-004 each registered type links its reference anchors per direction and names its secrets', () => {
    const types = registry.types();
    expect(types.length).toBeGreaterThanOrEqual(13);
    for (const { type, directions } of types) {
      const section = typeSection(type);
      expect(section, `no guide section {#${type}}`).toBeDefined();
      if (section === undefined) continue;
      const links = resolvedLinks(section.page, section.text);
      const reference = `reference/channels/${type}.md`;
      for (const direction of directions) {
        expect(links, `${type} ${direction}`).toContainEqual({
          path: reference,
          anchor: channelAnchor(type, direction),
        });
      }
      const secrets = registry.secretFields(type);
      if (secrets.length > 0) {
        expect(links, `${type} secrets`).toContainEqual({
          path: reference,
          anchor: `${type}-secrets`,
        });
      } else {
        expect(section.text, `${type} says it has no secrets`).toMatch(/no secret fields/i);
      }
      for (const field of secrets) {
        expect(section.text, `${type} names secret ${field.name}`).toContain(`\`${field.name}\``);
      }
      expect(section.text, `${type} names its local twin`).toMatch(/local twin/i);
    }
  });

  it('WP-905 deliverable 2 every type of the section 11 table has a section, and every section is such a type', () => {
    for (const type of SECTION_11_TYPES) expect(typeSection(type), type).toBeDefined();
    const registered = registry.types().map((t) => t.type);
    for (const type of registered) expect(SECTION_11_TYPES).toContain(type);
    for (const page of pages) {
      if (page.path === 'channels/index.md') continue;
      const typeAnchors = headingAnchors(page.text).filter((a) => SECTION_11_TYPES.includes(a));
      expect(typeAnchors.length, `${page.path} is a type or family page`).toBeGreaterThan(0);
    }
  });

  it('WP-905 deliverable 1 the overview links every type section', () => {
    const links = resolvedLinks(index, index.text);
    for (const type of SECTION_11_TYPES) {
      const section = typeSection(type);
      expect(links, type).toContainEqual({ path: section?.page.path, anchor: type });
    }
  });

  it('WP-905 deliverable 1 the overview covers the common behaviour, each in its own section', () => {
    for (const id of [
      'directions',
      'polling',
      'duplicates',
      'secrets',
      'test-connection',
      'filename-templates',
      'pollers-and-limits',
      'channel-health',
      'archive',
      'destinations',
    ]) {
      expect(sectionText(index.text, id), id).toBeDefined();
    }
  });

  it('WP-905 AC5 every settings example in the guide is valid for its type and direction', () => {
    const examples = pages.flatMap(settingsExamples);
    expect(examples.length).toBeGreaterThanOrEqual(10);
    for (const example of examples) {
      const parse = () =>
        registry.parseSettings(example.type, example.direction, JSON.parse(example.body));
      expect(parse, `${example.page} ${example.type} ${example.direction}`).not.toThrow();
    }
  });
});

describe('WP-905 local twins match the local worker', () => {
  /** The types the local worker registers under runtime `local`; its adapters never run here. */
  const unused = (): never => {
    throw new Error('The local twin test never connects');
  };
  const localTypes = buildLocalChannelRegistry('local', unused)
    .types()
    .map((t) => t.type);
  const sections = SECTION_11_TYPES.map((type) => ({ type, text: typeSection(type)?.text ?? '' }));

  it('WP-905 AC5 a section claims a local twin only for a type the local worker registers', () => {
    expect(localTypes).toContain('sftp');
    expect(localTypes).not.toContain('ses-in');
    expect(twinClaimProblems(sections, localTypes)).toEqual([]);
  });

  it('WP-905 AC5 the runtimes section names every type without a local twin', () => {
    const runtimes = sectionText(index.text, 'runtimes') ?? '';
    expect(runtimes).not.toMatch(/^Every channel type has a local twin/m);
    for (const type of SECTION_11_TYPES.filter((t) => !localTypes.includes(t))) {
      expect(runtimes, type).toContain(`\`${type}\``);
    }
  });

  it('WP-905 AC5 the twin check refuses a claimed twin for an unregistered type', () => {
    const claimed = [{ type: 'ses-in', text: '### Local twin\n\nThe local twin is a folder.' }];
    expect(twinClaimProblems(claimed, ['imap'])).toEqual([
      'ses-in: claims a local twin, but the local worker does not register it',
      'ses-in: the local worker does not register it; say it has no local twin',
    ]);
    expect(
      twinClaimProblems([{ type: 'ses-in', text: 'There is no local twin yet.' }], []),
    ).toEqual([]);
    expect(
      twinClaimProblems([{ type: 'imap', text: 'The local twin is GreenMail.' }], ['imap']),
    ).toEqual([]);
  });
});

describe('WP-905 filename templates', () => {
  const tokens = sectionText(index.text, 'filename-tokens') ?? '';
  const values = new Map(
    tableRows(sectionText(index.text, 'filename-example-values') ?? '').map(([k = '', v = '']) => [
      k,
      v,
    ]),
  );
  const examples = tableRows(sectionText(index.text, 'filename-examples') ?? '');
  const refused = tableRows(sectionText(index.text, 'filename-refused') ?? '');

  const render = (template: string) => {
    const start = BigInt(values.get('counter') ?? 'NaN');
    return renderFilename(
      template,
      {
        partner: values.get('partner'),
        messageType: values.get('messageType'),
        controlRef: values.get('controlRef'),
        businessRef: values.get('businessRef'),
        artifactId: values.get('artifactId') ?? '',
      },
      {
        clock: { now: () => new Date(values.get('created') ?? 'invalid') },
        timezone: values.get('timezone') ?? '',
        counter: async (_key, call) => start + BigInt(call),
      },
    );
  };

  it('WP-905 AC2 REQ-CH-001 every template token appears in the token table', () => {
    const first = tableRows(tokens).map((row) => row[0] ?? '');
    expect(first.length).toBeGreaterThanOrEqual(FILENAME_PLACEHOLDERS.length);
    for (const name of FILENAME_PLACEHOLDERS) {
      expect(
        first.some((cell) => cell === `{${name}}` || cell.startsWith(`{${name}:`)),
        name,
      ).toBe(true);
    }
  });

  it('WP-905 AC2 REQ-CH-001 every example renders to the printed result through renderFilename', async () => {
    expect(values.size).toBe(8);
    expect(examples.length).toBeGreaterThanOrEqual(6);
    const used = new Set<string>();
    for (const [template = '', printed = ''] of examples) {
      expect(await render(template), template).toBe(printed);
      for (const m of template.matchAll(/\{([A-Za-z]+)/g)) used.add(m[1] as string);
    }
    for (const name of FILENAME_PLACEHOLDERS) expect(used, name).toContain(name);
  });

  it('WP-905 AC2 REQ-CH-001 every refused template is refused with CONFIG_INVALID', async () => {
    expect(refused.length).toBeGreaterThanOrEqual(3);
    for (const [template = ''] of refused) {
      const error = await render(template).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(isSpurError(error) && error.code, template).toBe('CONFIG_INVALID');
    }
  });
});

describe('WP-905 examples use reserved names and invented credentials', () => {
  it('WP-905 AC4 every channel page passes the host, address and credential scan', () => {
    expect(pages.length).toBeGreaterThanOrEqual(9);
    expect(pages.flatMap(exampleProblems)).toEqual([]);
  });

  it('WP-905 AC4 the scan refuses real names, real addresses and real-looking credentials', () => {
    const page = (text: string): GuidePage => ({ path: 'x.md', text });
    expect(exampleProblems(page('https://sftp.partner.example/x and 192.0.2.10'))).toEqual([]);
    expect(exampleProblems(page('ranges 10.0.0.0/8 and fc00::/7 are refused'))).toEqual([]);
    expect(exampleProblems(page('[2001:db8::10] edi@partner.example.com'))).toEqual([]);
    expect(exampleProblems(page('"password": "example-password-1"'))).toEqual([]);
    expect(exampleProblems(page('https://partner.com/in'))).toHaveLength(1);
    expect(exampleProblems(page('send to ops@acme.co.uk'))).toHaveLength(1);
    expect(exampleProblems(page('"host": "ftp.acme.io"'))).toHaveLength(1);
    expect(exampleProblems(page('connect to 8.8.8.8 now'))).toHaveLength(1);
    expect(exampleProblems(page('or 2a00:1450:4001::200e'))).toHaveLength(1);
    expect(exampleProblems(page('"password": "Hunter2Secret9"'))).toHaveLength(1);
    expect(exampleProblems(page('AKIAABCDEFGHIJKLMNOP'))).toHaveLength(1);
    expect(exampleProblems(page('AKIAIOSFODNN7EXAMPLE'))).toEqual([]);
    expect(isReservedHostName('partner.example')).toBe(true);
    expect(isReservedHostName('example.org')).toBe(true);
    expect(isReservedHostName('example.co')).toBe(false);
    expect(isDocumentationAddress('198.51.100.7')).toBe(true);
    expect(isDocumentationAddress('2001:db9::1')).toBe(false);
  });
});

describe('WP-905 links into the generated reference resolve', () => {
  it('WP-905 AC6 the guide with the channel pages builds with no link problems', () => {
    expect(site.problems).toEqual([]);
    const sources = site.index.pages.map((p) => p.source);
    for (const page of pages) expect(sources, page.path).toContain(page.path);
  });

  it('WP-903 review gap a link to a table cell anchor resolves to an element with that id in the built page', () => {
    const html = (source: string) => site.files.get(source.replace(/\.md$/, '.html')) ?? '';
    let cellLinks = 0;
    for (const page of pages) {
      for (const link of resolvedLinks(page, page.text)) {
        if (link.anchor === undefined || !link.path.startsWith('reference/')) continue;
        const target = html(link.path);
        expect(target, `${page.path} -> ${link.path}#${link.anchor}`).toMatch(
          new RegExp(`id="${link.anchor}"`),
        );
        if (target.includes(`<span id="${link.anchor}">`)) cellLinks += 1;
      }
    }
    expect(cellLinks).toBeGreaterThan(0);
  });

  it('WP-903 review gap the link check accepts a cell anchor on another page and refuses a missing one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'docs-cell-'));
    temps.push(dir);
    writeFileSync(
      join(dir, 'nav.yaml'),
      'title: Fixture\nhome: index.md\nsections:\n  - title: A\n    pages:\n      - ref.md\n',
    );
    writeFileSync(
      join(dir, 'ref.md'),
      '# Ref\n\n## Settings {#demo-in}\n\n| Field | Type |\n| --- | --- |\n| {#demo-in-host} `host` | string |\n',
    );
    writeFileSync(join(dir, 'index.md'), '# Home\n\nSee [host](ref.md#demo-in-host).\n');
    const good = buildSite(dir);
    expect(good.problems).toEqual([]);
    expect(good.files.get('ref.html')).toContain('<td><span id="demo-in-host"></span>');
    writeFileSync(join(dir, 'index.md'), '# Home\n\nSee [port](ref.md#demo-in-port).\n');
    expect(buildSite(dir).problems).toEqual([
      'index.md:3: broken link "ref.md#demo-in-port": no heading with anchor #demo-in-port in ref.md',
    ]);
  });
});
