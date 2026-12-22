import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEdifactInterchange } from '@spur/edi-core';
import {
  type Field,
  type GrammarDocument,
  type GroupNode,
  grammarSource,
  loadGrammar,
  parseGrammar,
  type StructureNode,
} from '@spur/grammar';
import { describe, expect, it } from 'vitest';

// The generated UN/EDIFACT D.96A pack (WP-111). Expected values in the spot checks are read
// from the UNECE D.96A directory text (message segment tables, TRSD, TRCD and TRED).
const PACK = fileURLToPath(new URL('../edifact/D96A/', import.meta.url));

interface Manifest {
  release: string;
  messages: string[];
  codeLists: string[];
  cut: unknown[];
  source: { files: { name: string; sha256: string }[] };
}

const manifest = JSON.parse(readFileSync(join(PACK, 'manifest.json'), 'utf8')) as Manifest;
const docs = new Map<string, GrammarDocument>(
  manifest.messages.map((type) => [
    type,
    parseGrammar(readFileSync(join(PACK, `${type}.json`), 'utf8'), 'json'),
  ]),
);
const doc = (type: string): GrammarDocument => {
  const found = docs.get(`${type}_D96A`);
  if (found === undefined) throw new Error(`no ${type} grammar`);
  return found;
};

function findGroup(nodes: readonly StructureNode[], name: string): GroupNode | undefined {
  for (const node of nodes) {
    if (!('group' in node)) continue;
    if (node.group === name) return node;
    const inner = findGroup(node.children ?? [], name);
    if (inner !== undefined) return inner;
  }
  return undefined;
}

const group = (type: string, name: string) => {
  const found = findGroup(doc(type).structure ?? [], name);
  if (found === undefined) throw new Error(`no ${name} in ${type}`);
  const first = found.children[0];
  return {
    min: found.min ?? 0,
    max: found.max ?? 1,
    trigger: first && 'record' in first ? first.record : undefined,
  };
};

const field = (type: string, record: string, id: string): Field => {
  const found = doc(type).records?.[record]?.fields?.find((f) => f.id === id);
  if (found === undefined) throw new Error(`no ${record}.${id} in ${type}`);
  return found;
};

const allFields = (d: GrammarDocument): Field[] =>
  Object.values(d.records ?? {}).flatMap((r) =>
    (r.fields ?? []).flatMap((f) => [f, ...(f.composite ?? [])]),
  );

describe('D96A pack, AC1 every message', () => {
  it('WP-111 AC1 REQ-GRM-011 REQ-GRM-001 all 125 D.96A messages have a grammar that passes parseGrammar and loads', () => {
    expect(manifest.release).toBe('D96A');
    expect(docs.size).toBe(125);
    const source = grammarSource([...docs.values()]);
    for (const type of [
      'ORDERS',
      'INVOIC',
      'DESADV',
      'ORDRSP',
      'PRICAT',
      'APERAK',
      'IFTMIN',
      'CUSDEC',
    ]) {
      expect(loadGrammar(`edifact/${type}_D96A`, source).compiled).toBeDefined();
    }
  });

  it('WP-111 AC1 REQ-GRM-016 messages, segments and elements carry the directory title and description', () => {
    for (const d of docs.values()) {
      expect(d.title).toMatch(/\(UN\/EDIFACT [A-Z]{6}, D\.96A\)$/);
      expect(d.description).toBeTruthy();
      expect(d.envelope).toEqual({ kind: 'edifact', documentStart: 'UNH', documentEnd: 'UNT' });
      for (const [tag, record] of Object.entries(d.records ?? {})) {
        expect(record.title, tag).toBeTruthy();
        expect(record.description, tag).toBeTruthy();
        for (const f of record.fields ?? []) {
          expect(f.title, `${tag}.${f.id}`).toBeTruthy();
          // The syntax rules give no remark for the UNH composites S009 and S010.
          if (!(tag === 'UNH' && ['S009', 'S010'].includes(f.id)))
            expect(f.description, `${tag}.${f.id}`).toBeTruthy();
          for (const sub of f.composite ?? []) {
            expect(sub.title, `${tag}.${f.id}.${sub.id}`).toBeTruthy();
            expect(sub.description, `${tag}.${f.id}.${sub.id}`).toBeTruthy();
          }
        }
      }
    }
  });
});

describe('D96A pack, AC2 spot checks against the directory text', () => {
  it('WP-111 AC2 1 ORDERS segment group 2: C 99, trigger NAD', () => {
    expect(group('ORDERS', 'SG2')).toEqual({ min: 0, max: 99, trigger: 'NAD' });
  });

  it('WP-111 AC2 2 ORDERS segment group 25: C 200000, trigger LIN', () => {
    expect(group('ORDERS', 'SG25')).toEqual({ min: 0, max: 200000, trigger: 'LIN' });
  });

  it('WP-111 AC2 3 ORDERS BGM composite C002 sub-fields 1001, 1131, 3055, 1000', () => {
    expect(
      field('ORDERS', 'BGM', 'C002').composite?.map((s) => [s.id, s.type, s.max, s.req ?? false]),
    ).toEqual([
      ['1001', 'AN', 3, false],
      ['1131', 'AN', 3, false],
      ['3055', 'AN', 3, false],
      ['1000', 'AN', 35, false],
    ]);
  });

  it('WP-111 AC2 4 ORDERS QTY composite C186: 6063 M an..3, 6060 M n..15, 6411 C an..3', () => {
    const c186 = field('ORDERS', 'QTY', 'C186');
    expect(c186.description).toBe(
      'Quantity information in a transaction, qualified when relevant.',
    );
    expect(c186.composite?.map((s) => [s.id, s.type, s.max, s.req ?? false])).toEqual([
      ['6063', 'AN', 3, true],
      ['6060', 'R', 15, true],
      ['6411', 'AN', 3, false],
    ]);
  });

  it('WP-111 AC2 5 ORDERS BGM element 1004: an..35 with the TRED description', () => {
    expect(field('ORDERS', 'BGM', '1004')).toMatchObject({
      title: 'Document/message number',
      description: 'Reference number assigned to the document/message by the issuer.',
      type: 'AN',
      max: 35,
    });
  });

  it('WP-111 AC2 6 INVOIC segment group 25: C 9999999, trigger LIN', () => {
    expect(group('INVOIC', 'SG25')).toEqual({ min: 0, max: 9999999, trigger: 'LIN' });
  });

  it('WP-111 AC2 7 INVOIC segment group 26: C 5, trigger MOA', () => {
    expect(group('INVOIC', 'SG26')).toEqual({ min: 0, max: 5, trigger: 'MOA' });
  });

  it('WP-111 AC2 8 DESADV segment group 10: C 9999, trigger CPS; NAD function text', () => {
    expect(group('DESADV', 'SG10')).toEqual({ min: 0, max: 9999, trigger: 'CPS' });
    expect(doc('DESADV').records?.NAD?.description).toBe(
      'To specify the name/address and their related function, either by CO82 only and/or ' +
        'unstructured by CO58 or structured by CO80 thru 3207.',
    );
  });

  it('WP-111 AC2 9 ORDRSP segment groups 2 (C 1, AJT) and 26 (C 200000, LIN)', () => {
    expect(group('ORDRSP', 'SG2')).toEqual({ min: 0, max: 1, trigger: 'AJT' });
    expect(group('ORDRSP', 'SG26')).toEqual({ min: 0, max: 200000, trigger: 'LIN' });
  });

  it('WP-111 AC2 10 PRICAT segment groups 2 (C 99, NAD) and 25 (C 5, TAX)', () => {
    expect(group('PRICAT', 'SG2')).toEqual({ min: 0, max: 99, trigger: 'NAD' });
    expect(group('PRICAT', 'SG25')).toEqual({ min: 0, max: 5, trigger: 'TAX' });
  });

  it('WP-111 AC2 11 NAD party qualifier 3035: M an..3, coded', () => {
    expect(field('ORDERS', 'NAD', '3035')).toMatchObject({
      req: true,
      type: 'AN',
      max: 3,
      codes: 'edifact_3035',
    });
  });
});

describe('D96A pack, AC3 code lists', () => {
  it('WP-111 AC3 REQ-CL-002 code lists have a meaning per code and every codes reference exists', () => {
    const lists = new Set(manifest.codeLists);
    expect(lists.size).toBeGreaterThan(200);
    for (const d of docs.values()) {
      for (const f of allFields(d))
        if (f.codes !== undefined) expect(lists.has(f.codes), f.codes).toBe(true);
    }
    const list = JSON.parse(readFileSync(join(PACK, 'codes/edifact_1001.json'), 'utf8')) as {
      code: string;
      columns: string[];
      entries: Record<string, { meaning: string }>;
    };
    expect(list.code).toBe('edifact_1001');
    expect(list.columns).toEqual(['meaning']);
    expect(list.entries['1']).toEqual({ meaning: 'Certificate of analysis' });
    expect(list.entries['220']?.meaning).toBe('Order');
    for (const entry of Object.values(list.entries)) expect(entry.meaning).toBeTruthy();
  });
});

describe('D96A pack, AC6 ORDERS through the EDIFACT codec', () => {
  it('WP-111 AC6 REQ-GRM-011 a hand-written ORDERS interchange parses without structure issues', () => {
    const compiled = loadGrammar('edifact/ORDERS_D96A', grammarSource([doc('ORDERS')])).compiled;
    // Invented content: parties, article numbers and references are made up.
    const message =
      "UNH+1+ORDERS:D:96A:UN'BGM+220+PO-TEST-0001+9'DTM+137:20261222:102'" +
      "RFF+CT:CONTRACT-7'NAD+BY+5400000000017::9'NAD+SU+5400000000024::9'CUX+2:EUR:9'" +
      "LIN+1++4000000000016:EN'QTY+21:48'PRI+AAA:12.50'LIN+2++4000000000023:EN'QTY+21:6.5'" +
      "UNS+S'CNT+2:2'UNT+15+1'";
    const input = new TextEncoder().encode(
      `UNB+UNOC:3+SENDER01:14+RECEIVER01:14+261222:0900+ICREF1'${message}UNZ+1+ICREF1'`,
    );
    const result = parseEdifactInterchange(input, compiled);
    expect(result.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(result.issues.filter((i) => i.code === 'PARSE_STRUCTURE')).toEqual([]);
    expect(result.documents[0]?.tree.c?.map((n) => n.rec)).toEqual([
      'UNH',
      'BGM',
      'DTM',
      'SG1',
      'SG2',
      'SG2',
      'SG7',
      'SG25',
      'SG25',
      'UNS',
      'CNT',
      'UNT',
    ]);
  });
});

describe('D96A pack, AC7 description length', () => {
  it('WP-111 AC7 REQ-GRM-015 no description exceeds 4,000 characters; the manifest lists cuts', () => {
    const lengths: number[] = [];
    const visit = (nodes: readonly StructureNode[]): void => {
      for (const node of nodes) {
        lengths.push(node.description?.length ?? 0);
        if ('group' in node) visit(node.children ?? []);
      }
    };
    for (const d of docs.values()) {
      lengths.push(d.description?.length ?? 0);
      visit(d.structure ?? []);
      for (const r of Object.values(d.records ?? {})) lengths.push(r.description?.length ?? 0);
      for (const f of allFields(d)) lengths.push(f.description?.length ?? 0);
    }
    expect(Math.max(...lengths)).toBeLessThanOrEqual(4000);
    // No D.96A directory text is longer than 4,000 characters, so nothing was cut.
    expect(manifest.cut).toEqual([]);
  });
});
