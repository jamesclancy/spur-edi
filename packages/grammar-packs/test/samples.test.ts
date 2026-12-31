import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CodecRegistry,
  parseDocument,
  serializeDocument,
  treeEquals,
  xmlCodec,
} from '@spur/edi-core';
import {
  type Documentation,
  type Field,
  type GrammarDocument,
  grammarSource,
  loadGrammar,
  parseGrammar,
  type StructureNode,
} from '@spur/grammar';
import { describe, expect, it } from 'vitest';

const SAMPLES = fileURLToPath(new URL('../samples/', import.meta.url));

interface ManifestEntry {
  path: string;
  editype: string;
  messageType: string;
  format: 'yaml' | 'json';
  source: string;
  sha256: string;
}

const manifest = JSON.parse(readFileSync(join(SAMPLES, 'manifest.json'), 'utf8')) as {
  samples: ManifestEntry[];
};

function listFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? listFiles(join(dir, entry.name))
      : [relative(SAMPLES, join(dir, entry.name))],
  );
}

const sampleFiles = listFiles(SAMPLES)
  .filter((p) => /\.sample\.(yaml|json)$/.test(p))
  .sort();

const load = (entry: ManifestEntry): GrammarDocument =>
  parseGrammar(readFileSync(join(SAMPLES, entry.path), 'utf8'), entry.format);

const byEditype = (editype: string): ManifestEntry => {
  const entry = manifest.samples.find((s) => s.editype === editype);
  if (entry === undefined) throw new Error(`no ${editype} sample`);
  return entry;
};

const DOC_KEYS = ['title', 'description', 'usage', 'example'] as const;
const fullyDocumented = (node: Documentation): boolean =>
  DOC_KEYS.every((k) => node[k] !== undefined);

function groupsOf(nodes: readonly StructureNode[]): StructureNode[] {
  return nodes.flatMap((n) => (n.children === undefined ? [] : [n, ...groupsOf(n.children)]));
}

function recordIds(nodes: readonly StructureNode[]): string[] {
  return nodes.flatMap((n) => (n.children === undefined ? [n.record] : recordIds(n.children)));
}

describe('sample grammars', () => {
  it('REQ-GRM-001 CR-043 has one sample per editype with a grammar, and none for raw', () => {
    expect(manifest.samples.map((s) => s.editype).sort()).toEqual(
      [
        'csv',
        'edifact',
        'fixed',
        'json',
        'x12',
        'xml',
        'idoc',
        'tradacoms',
        'xlsx',
        'template',
      ].sort(),
    );
    expect(manifest.samples.map((s) => s.path).sort()).toEqual(sampleFiles);
  });

  it.each(manifest.samples)('REQ-GRM-001 sample $path validates', (entry) => {
    const doc = load(entry);
    expect(doc.editype).toBe(entry.editype);
    expect(doc.messageType).toBe(entry.messageType);
    expect(doc.extends ?? null).toBeNull();
  });

  it.each(manifest.samples)('REQ-GRM-001 manifest checksum matches $path', (entry) => {
    const bytes = readFileSync(join(SAMPLES, entry.path));
    expect(createHash('sha256').update(bytes).digest('hex')).toBe(entry.sha256);
  });

  it.each(manifest.samples)(
    'REQ-GRM-015 sample $path documents a group or record, a composite and a field',
    (entry) => {
      const doc = load(entry);
      expect(doc.title).toBeDefined();
      expect(doc.description).toBeDefined();
      const records = Object.values(doc.records ?? {});
      const fields: Field[] = records.flatMap((r) => r.fields ?? []);
      const nodes: Documentation[] = [...groupsOf(doc.structure ?? []), ...records];
      expect(nodes.some(fullyDocumented), 'group or record').toBe(true);
      expect(
        fields.some((f) => f.composite !== undefined && fullyDocumented(f)),
        'composite',
      ).toBe(true);
      expect(
        fields.some((f) => f.composite === undefined && fullyDocumented(f)),
        'field',
      ).toBe(true);
    },
  );

  it('REQ-GRM-015 Q-1095 the EDIFACT sample is invented and claims no UNECE text', () => {
    expect(byEditype('edifact')).toMatchObject({
      path: 'edifact/ORDERS_D96A.sample.yaml',
      source: 'original (invented, modelled on the UN/EDIFACT ORDERS D.96A structure)',
    });
    const text = readFileSync(join(SAMPLES, 'edifact/ORDERS_D96A.sample.yaml'), 'utf8');
    expect(text).not.toMatch(/come from the UNECE/i);
    const fictional = ['x12', 'tradacoms', 'idoc'];
    for (const entry of manifest.samples.filter(
      (s) => !['edifact', ...fictional].includes(s.editype),
    )) {
      expect(entry.source).toBe('original');
    }
  });
});

describe('v1.1 samples (CR-043, Q-740)', () => {
  it.each([
    ['tradacoms', { kind: 'tradacoms', documentStart: 'MHD', documentEnd: 'MTR' }],
    ['idoc', { kind: 'idoc', documentStart: 'EDI_DC40', documentEnd: 'EDI_DC40' }],
  ])(
    'REQ-GRM-001 CR-043 Q-740 the %s sample is a fictional message in a real envelope',
    (editype, envelope) => {
      const entry = byEditype(editype);
      const doc = load(entry);
      expect(doc.envelope).toEqual(envelope);
      expect(doc.description).toMatch(/fictional/i);
      expect(entry.source).toBe('original (fictional)');
    },
  );

  it('REQ-GRM-001 CR-043 the xlsx sample names its sheet and the template sample its text', () => {
    const xlsx = load(byEditype('xlsx'));
    expect(xlsx.syntax?.sheet).toBe('Orders');
    expect(xlsx.envelope).toBeUndefined();
    const template = load(byEditype('template'));
    expect(template.syntax?.template).toContain('{{#each ORDER/LIN}}');
    expect(template.envelope).toBeUndefined();
  });
});

describe('x12 sample (REQ-GRM-012, D-10)', () => {
  const INVENTED_BODY_IDS = ['ZHD', 'ZLN', 'ZTT'];
  const entry = byEditype('x12');
  const doc = load(entry);
  const order = recordIds(doc.structure ?? []);

  it('REQ-GRM-012 wraps the body in the real envelope ISA, GS, ST, SE, GE, IEA', () => {
    const envelope = order.filter((id) => !INVENTED_BODY_IDS.includes(id));
    expect(envelope).toEqual(['ISA', 'GS', 'ST', 'SE', 'GE', 'IEA']);
    expect(doc.envelope).toEqual({ kind: 'x12', documentStart: 'ST', documentEnd: 'SE' });
  });

  it('REQ-GRM-012 uses only invented record ids inside ST..SE', () => {
    const body = order.slice(order.indexOf('ST') + 1, order.indexOf('SE'));
    expect(body.length).toBeGreaterThan(0);
    for (const id of body) expect(INVENTED_BODY_IDS).toContain(id);
    const defined = Object.keys(doc.records ?? {}).filter(
      (id) => !['ISA', 'GS', 'ST', 'SE', 'GE', 'IEA'].includes(id),
    );
    expect(defined.sort()).toEqual(INVENTED_BODY_IDS);
  });

  it('REQ-GRM-012 says it is fictional, in the grammar and in the manifest', () => {
    expect(doc.messageType).toBe('ZZ_DEMO_ORDER');
    expect(doc.description).toMatch(/fictional/i);
    expect(entry.source).toBe('original (fictional)');
  });

  it('REQ-GRM-012 uses no code lists in the x12 sample', () => {
    const fields = Object.values(doc.records ?? {}).flatMap((r) => r.fields ?? []);
    const all = fields.flatMap((f) => [f, ...(f.composite ?? [])]);
    expect(all.filter((f) => f.codes !== undefined)).toEqual([]);
  });
});

describe('xml sample (REQ-GRM-006, Q-166)', () => {
  const entry = byEditype('xml');
  const doc = load(entry);
  const grammar = loadGrammar('xml/acme_order_v1@1', grammarSource([doc])).compiled;
  const registry = new CodecRegistry().register(xmlCodec);
  const namespace = doc.syntax?.namespaces?.acme ?? '';
  const root = (body: string): string =>
    `<acme:Order xmlns:acme="${namespace}">${body}</acme:Order>`;
  const errors = (xml: string) =>
    xmlCodec
      .tokenize(new TextEncoder().encode(xml), { grammar: doc, checksum: '' })
      .issues.filter((i) => i.severity === 'error');

  it('WP-115 AC6 Q-166 root, record ids and element field ids carry the acme prefix', () => {
    expect(doc.syntax?.root).toBe('acme:Order');
    const records = Object.entries(doc.records ?? {});
    expect(records.length).toBeGreaterThan(0);
    for (const [id, record] of records) {
      expect(id).toMatch(/^acme:/);
      for (const field of record.fields ?? []) {
        expect(field.id).toMatch(/^(?:acme:|@)/);
        for (const sub of field.composite ?? []) expect(sub.id).toMatch(/^(?:acme:|@)/);
      }
    }
    expect(recordIds(doc.structure ?? []).every((id) => id.startsWith('acme:'))).toBe(true);
  });

  it('WP-115 AC6 REQ-GRM-006 the document example parses with no error and round-trips', () => {
    const input = new TextEncoder().encode(String(doc.example));
    const parsed = parseDocument(input, grammar, { registry });
    expect(parsed.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(parsed.tree.c?.map((n) => n.rec)).toEqual(['acme:Header', 'Lines']);
    const written = serializeDocument(parsed.tree, grammar, { registry });
    expect(written.issues).toEqual([]);
    const again = parseDocument(written.bytes, grammar, { registry });
    expect(again.issues).toEqual([]);
    expect(treeEquals(again.tree, parsed.tree)).toBe(true);
  });

  it('WP-115 AC6 REQ-GRM-006 every group and record example parses with no error', () => {
    const examples = [
      ...groupsOf(doc.structure ?? []).map((g) => g.example),
      ...Object.values(doc.records ?? {}).map((r) => r.example),
    ];
    expect(examples.length).toBeGreaterThan(0);
    for (const example of examples) expect(errors(root(String(example))), example).toEqual([]);
  });

  it('WP-115 AC6 REQ-GRM-006 every XML field example parses inside its record with no error', () => {
    let checked = 0;
    for (const [id, record] of Object.entries(doc.records ?? {})) {
      for (const field of record.fields ?? []) {
        const example = String(field.example ?? '');
        if (!example.startsWith('<')) continue;
        checked++;
        const input = root(`<${id}>${example}</${id}>`);
        expect(errors(input), example).toEqual([]);
      }
    }
    expect(checked).toBeGreaterThan(0);
  });
});
