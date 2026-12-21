import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type Documentation,
  type Field,
  type GrammarDocument,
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
  it('REQ-GRM-001 has one sample per v1 editype with a grammar, and none for raw', () => {
    expect(manifest.samples.map((s) => s.editype).sort()).toEqual(
      ['csv', 'edifact', 'fixed', 'json', 'x12', 'xml'].sort(),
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

  it('REQ-GRM-015 the EDIFACT sample names UNECE D.96A as its source', () => {
    expect(byEditype('edifact')).toMatchObject({
      path: 'edifact/ORDERS_D96A.sample.yaml',
      source: 'UNECE UN/EDIFACT D.96A directory',
    });
    for (const entry of manifest.samples.filter((s) => !['edifact', 'x12'].includes(s.editype))) {
      expect(entry.source).toBe('original');
    }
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
