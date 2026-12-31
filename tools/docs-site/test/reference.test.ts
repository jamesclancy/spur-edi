import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CATALOGUE, envelopeProfileSettingsSchema } from '@spur/domain';
import { toFormJsonSchema } from '@spur/form-schemas';
import { createFormRegistry } from '@spur/form-schemas/registry';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { checkReference, writeReference } from '../src/reference/check.ts';
import {
  channelAnchor,
  envelopeAnchor,
  errorAnchor,
  generateReference,
  type ReferenceInput,
  settingsRows,
} from '../src/reference/generate.ts';
import { loadReferenceInput } from '../src/reference/source.ts';
import { buildSite } from '../src/site.ts';

const guideDir = fileURLToPath(new URL('../../../docs/guide', import.meta.url));
const genCli = fileURLToPath(new URL('../src/cli/gen.ts', import.meta.url));
const temps: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), 'docs-ref-'));
  temps.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true });
});

const input = loadReferenceInput();
const pages = generateReference(input);
const site = buildSite(guideDir);
const anchorsOf = (path: string): string[] =>
  site.index.pages.find((page) => page.source === path)?.anchors ?? [];

/** A small invented channel set: the fixture schema AC3 changes. */
function fixtureInput(hostHelp = 'Server name.'): ReferenceInput {
  const settings = toFormJsonSchema(
    z.strictObject({
      host: z.string().min(1).max(255).meta({ description: hostHelp }),
      port: z.number().int().min(1).max(65535).default(22).meta({ description: 'TCP port.' }),
      mode: z.enum(['a', 'b']).optional(),
      token: z.string().default('do-not-show').meta({ writeOnly: true }),
      auth: z
        .discriminatedUnion('kind', [
          z.object({ kind: z.literal('none').meta({ description: 'No auth.' }) }),
          z.object({ kind: z.literal('key'), keyId: z.string().meta({ description: 'Key id.' }) }),
        ])
        .default({ kind: 'none' }),
      items: z.array(z.object({ name: z.string() })).max(3),
      tags: z.array(z.enum(['x', 'y'])).optional(),
      headers: z.record(z.string().regex(/^[a-z|`]+$/), z.string().max(10)).optional(),
      either: z.union([z.string().email(), z.number()]).nullable().optional(),
    }),
  );
  return {
    channels: [
      {
        type: 'zeta',
        direction: 'out',
        mode: 'direct',
        settings: toFormJsonSchema(z.strictObject({})),
        secretFields: [],
      },
      {
        type: 'demo',
        direction: 'out',
        mode: 'renames',
        settings,
        secretFields: [{ name: 'password', required: true, description: 'Pass | word.' }],
      },
      {
        type: 'demo',
        direction: 'in',
        mode: 'polled',
        settings,
        secretFields: [{ name: 'password', required: true, description: 'Pass | word.' }],
      },
    ],
    envelope: { X12: toFormJsonSchema(z.object({ editype: z.literal('x12') })) },
    partnerAttributes: toFormJsonSchema(z.object({ flag: z.boolean().optional() })),
    errors: {
      B_CODE: { severity: 'warning', retryable: true, help: 'B.' },
      A_CODE: ERROR_CATALOGUE.INTERNAL,
    },
  };
}

/** The editype tags of the domain's envelope profile union, read from the Zod schema itself. */
function envelopeEditypes(): string[] {
  type Def = {
    type: string;
    out?: { _zod: { def: Def } };
    innerType?: { _zod: { def: Def } };
    values?: unknown[];
    options?: { shape: { editype: { _zod: { def: Def } } } }[];
  };
  const literal = (def: Def): Def => (def.innerType ? literal(def.innerType._zod.def) : def);
  let def = envelopeProfileSettingsSchema._zod.def as unknown as Def;
  while (def.type === 'pipe' && def.out !== undefined) def = def.out._zod.def;
  return (def.options ?? []).map((o) => String(literal(o.shape.editype._zod.def).values?.[0]));
}

describe('coverage of the registry and catalogue', () => {
  it('WP-903 AC1 REQ-WEB-009 every registered type and direction has a section, and every section a registered type', () => {
    const registry = createFormRegistry();
    const registered = registry
      .types()
      .flatMap(({ type, directions }) => directions.map((d) => channelAnchor(type, d)));
    expect(registered.length).toBeGreaterThan(0);
    for (const { type, directions } of registry.types()) {
      const anchors = anchorsOf(`reference/channels/${type}.md`);
      for (const d of directions) expect(anchors, type).toContain(channelAnchor(type, d));
    }
    const pagesOnSite = site.index.pages.filter((p) => p.source.startsWith('reference/channels/'));
    const types = registry.types().map((t) => t.type);
    for (const page of pagesOnSite) {
      const type = page.source.replace(/^reference\/channels\/|\.md$/g, '');
      expect(types, page.source).toContain(type);
      const sections = page.anchors.filter(
        (a) => /^.+-(in|out)$/.test(a) && a.startsWith(`${type}-`),
      );
      for (const section of sections) expect(registered, page.source).toContain(section);
    }
    expect(pagesOnSite.length).toBe(types.length);
  });

  it('WP-903 AC2 REQ-ENV-005 REQ-ENG-007 every envelope variant and every error code has a section and anchor', () => {
    const editypes = envelopeEditypes();
    expect(editypes.length).toBeGreaterThanOrEqual(4);
    const envelopeAnchors = anchorsOf('reference/envelopes.md');
    for (const editype of editypes) expect(envelopeAnchors).toContain(envelopeAnchor(editype));
    expect(envelopeAnchors).toContain('inheritance');
    const errorAnchors = anchorsOf('reference/errors.md');
    for (const code of Object.keys(ERROR_CATALOGUE))
      expect(errorAnchors).toContain(errorAnchor(code));
    expect(errorAnchor('PARSE_SYNTAX')).toBe('PARSE_SYNTAX');
  });

  it('WP-903 deliverable 2 channel pages anchor every field, and secret fields are listed', () => {
    const sftp = anchorsOf('reference/channels/sftp.md');
    expect(sftp).toEqual(
      expect.arrayContaining(['sftp-in', 'sftp-out', 'sftp-in-host', 'sftp-secrets']),
    );
    expect(sftp).toContain('sftp-secret-password');
    const page = pages.get('reference/channels/sftp.md') ?? '';
    expect(page).toMatch(/\| \{#sftp-secret-password\} `password` \| (yes|no) \| write-only \|/);
  });
});

describe('page content', () => {
  const demo = generateReference(fixtureInput());

  it('WP-903 deliverable 2 every page starts with a line saying it is generated and from which source', () => {
    for (const [path, text] of [...pages, ...demo]) {
      expect(text.split('\n')[0], path).toMatch(
        /^Generated by `pnpm docs:gen` from .+\. Do not edit/,
      );
    }
  });

  it('WP-903 deliverable 2 a channel page has direction, mode and a field table per direction', () => {
    const page = demo.get('reference/channels/demo.md') ?? '';
    expect(page).toContain('# demo channel');
    expect(page).toContain('Directions: inbound and outbound.');
    expect(page.indexOf('{#demo-in}')).toBeLessThan(page.indexOf('{#demo-out}'));
    expect(page).toContain('Polled: Spur checks the source');
    expect(page).toContain('renamed when it is complete');
    expect(page).toContain(
      '| {#demo-in-host} `host` | string | yes |  | 1 to 255 characters | Server name. |',
    );
    expect(page).toContain(
      '| {#demo-in-port} `port` | integer | no | `22` | 1 to 65535 | TCP port. |',
    );
    expect(page).toContain('| {#demo-in-mode} `mode` | string | no |  | `"a"`, `"b"` |  |');
    expect(page).toContain(
      '| {#demo-in-auth} `auth` | object, one of | no | `{"kind":"none"}` | `kind`: `"none"`, `"key"` |',
    );
    expect(page).toContain(
      '| {#demo-in-auth-key-keyId} `auth.keyId` | string | yes |  |  | Only when `auth.kind` is `"key"`. Key id. |',
    );
    expect(page).toContain(
      '| {#demo-in-auth-none} `auth.kind` | string | yes |  | `"none"` | No auth. |',
    );
    expect(page).toContain('| {#demo-in-items-name} `items[].name` | string | yes |');
    expect(page).toContain(
      '| {#demo-in-items} `items` | array of objects | yes |  | at most 3 items |',
    );
    expect(page).toContain('array of string | no |  | each: `"x"`, `"y"`');
    expect(page).toContain(
      'map of string | no |  | names: matches `` ^[a-z\\|`]+$ ``; values: at most 10 characters',
    );
    expect(page).toContain(
      '| {#demo-in-either} `either` | string or number | no |  | format `email` |',
    );
    expect(page).toContain(
      '| {#demo-secret-password} `password` | yes | write-only | Pass \\| word. |',
    );
    expect(demo.get('reference/channels/zeta.md')).toContain(
      'This direction has no settings fields.',
    );
    expect(demo.get('reference/channels/zeta.md')).toContain(
      'This channel type has no secret fields.',
    );
  });

  it('WP-903 deliverable 2 envelope, partner attribute and error pages', () => {
    expect(demo.get('reference/envelopes.md')).toContain('## X12 {#x12}');
    expect(demo.get('reference/envelopes.md')).toContain(
      'tenant default, then the editype default',
    );
    expect(demo.get('reference/partner-attributes.md')).toContain(
      '{#attributes-flag} `flag` | boolean',
    );
    const errors = demo.get('reference/errors.md') ?? '';
    expect(errors).toContain('| {#B_CODE} `B_CODE` | warning | yes | B. |');
    expect(errors.indexOf('A_CODE')).toBeLessThan(errors.indexOf('B_CODE'));
  });

  it('WP-903 AC5 REQ-CH-004 no page shows a secret value or a default for a secret field', () => {
    const page = demo.get('reference/channels/demo.md') ?? '';
    expect(page).not.toContain('do-not-show');
    expect(page).toMatch(/\| \{#demo-in-token\} `token` \| string \| no \| {2}\|/);
    for (const channel of input.channels) {
      const text = pages.get(`reference/channels/${channel.type}.md`) ?? '';
      for (const field of channel.secretFields) {
        const rows = text.split('\n').filter((line) => line.includes(`\`${field.name}\``));
        const secretRow = rows.find((line) => line.includes(`-secret-${field.name}}`));
        expect(secretRow, `${channel.type} ${field.name}`).toMatch(
          /\| (yes|no) \| write-only \| [^|`]*\|$/,
        );
      }
      for (const row of settingsRows(channel.settings, 'x')) {
        const names = channel.secretFields.map((f) => f.name);
        const last =
          row.path
            .split(/[.[\]]+/)
            .filter(Boolean)
            .at(-1) ?? '';
        if (names.includes(last))
          expect(row.default, `${channel.type} ${row.path}`).toBeUndefined();
      }
    }
  });
});

describe('staleness and determinism', () => {
  it('WP-903 deliverable 4 the committed reference pages match the schemas', () => {
    expect(checkReference(guideDir, pages)).toEqual([]);
  });

  it('WP-903 AC3 changing one field description fails the staleness check with the file and the command', () => {
    const guide = tempDir();
    writeReference(guide, generateReference(fixtureInput()));
    expect(checkReference(guide, generateReference(fixtureInput()))).toEqual([]);
    const problems = checkReference(
      guide,
      generateReference(fixtureInput('Host name or address.')),
    );
    expect(problems).toEqual([
      'reference/channels/demo.md is out of date: run `pnpm docs:gen` and commit the result',
    ]);
  });

  it('WP-903 deliverable 4 a missing or extra generated page is reported, and writing removes the extra', () => {
    const guide = tempDir();
    const files = generateReference(fixtureInput());
    writeReference(guide, files);
    rmSync(join(guide, 'reference/errors.md'));
    writeFileSync(join(guide, 'reference/channels/gone.md'), '# gone\n');
    expect(checkReference(guide, files)).toEqual([
      'reference/errors.md is missing: run `pnpm docs:gen` and commit the result',
      'reference/channels/gone.md is not generated any more: run `pnpm docs:gen` and commit the result',
    ]);
    writeFileSync(join(guide, 'keep.md'), '# keep\n');
    writeReference(guide, files);
    expect(checkReference(guide, files)).toEqual([]);
    expect(readFileSync(join(guide, 'keep.md'), 'utf8')).toBe('# keep\n');
  });

  it('WP-903 AC6 deliverable 3 two generator runs give identical files, with types sorted', () => {
    expect([...generateReference(loadReferenceInput())]).toEqual([...pages]);
    const keys = [...generateReference(fixtureInput()).keys()];
    expect(keys.indexOf('reference/channels/demo.md')).toBeLessThan(
      keys.indexOf('reference/channels/zeta.md'),
    );
    // WP-901c: one CLI run in its own process against one in-process run with freshly loaded
    // inputs. Two CLI runs cost two cold Node starts, which hit the 20 s timeout on slow CI
    // runners; a separate process still gives the runs nothing in common to hide an unstable sort.
    const first = tempDir();
    const second = tempDir();
    for (const dir of [first, second]) cpSync(guideDir, dir, { recursive: true });
    execFileSync(process.execPath, [genCli, '--guide', first]);
    writeReference(second, generateReference(loadReferenceInput()));
    const tree = (dir: string) =>
      readdirSync(join(dir, 'reference'), { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => join(e.parentPath, e.name).slice(dir.length))
        .sort()
        .map((p) => [p, readFileSync(join(dir, p), 'utf8')]);
    expect(tree(first)).toEqual(tree(second));
    expect(checkReference(first, pages)).toEqual([]);
  });

  it('WP-903 AC3 the CLI check mode exits non-zero and names the command', () => {
    const guide = tempDir();
    cpSync(guideDir, guide, { recursive: true });
    writeFileSync(join(guide, 'reference/errors.md'), 'stale\n');
    let output = '';
    try {
      execFileSync(process.execPath, [genCli, '--guide', guide, '--check'], { stdio: 'pipe' });
    } catch (error) {
      output = String((error as { stderr: Buffer }).stderr);
    }
    expect(output).toContain('reference/errors.md is out of date: run `pnpm docs:gen`');
  });

  it('WP-903 AC6 the guide with the generated pages builds with no link problems', () => {
    expect(site.problems).toEqual([]);
    for (const path of pages.keys()) expect(anchorsOf(path).length, path).toBeGreaterThan(0);
  });
});
