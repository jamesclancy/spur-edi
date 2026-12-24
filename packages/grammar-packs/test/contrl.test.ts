import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  codeListLookup,
  createCodecRegistry,
  createFieldValidator,
  parseEdifactInterchange,
  serializeDocument,
} from '@spur/edi-core';
import {
  type Field,
  type GroupNode,
  grammarSource,
  loadGrammar,
  parseGrammar,
  type StructureNode,
} from '@spur/grammar';
import { describe, expect, it } from 'vitest';

// The CONTRL pack (WP-308a). Expected values are transcribed from TRADE/WP.4/R.1186, Syntax and
// service report message (CONTRL), 8 January 1996: 4.3.1 segment table, 5.2.3 segment
// specifications, 5.3.3 composite specifications and 5.5 code lists.
const PACK = fileURLToPath(new URL('../edifact/CONTRL/', import.meta.url));
const read = (path: string): string => readFileSync(join(PACK, path), 'utf8');

interface CodeListFile {
  code: string;
  name: string;
  columns: string[];
  entries: Record<string, Record<string, string>>;
}

const manifest = JSON.parse(read('manifest.json')) as {
  release: string;
  messages: string[];
  codeLists: string[];
  source: { document: string; date: string; files: { name: string; sha256: string }[] };
  files: { path: string; sha256: string }[];
};
const doc = parseGrammar(read('CONTRL_22.json'), 'json');
const lists = manifest.codeLists.map(
  (code) => JSON.parse(read(`codes/${code}.json`)) as CodeListFile,
);
const compiled = () => loadGrammar('edifact/CONTRL_22@1', grammarSource([doc])).compiled;

/** `TAG min..max` for each node, groups indented by their children. */
function outline(nodes: readonly StructureNode[], depth = 0): string[] {
  return nodes.flatMap((node) => {
    const pad = '  '.repeat(depth);
    const span = `${node.min ?? 0}..${node.max ?? 1}`;
    if (node.record !== undefined) return [`${pad}${node.record} ${span}`];
    const group = node as GroupNode;
    return [`${pad}${group.group} ${span}`, ...outline(group.children, depth + 1)];
  });
}

/** One field as R.1186 writes it: id, M or C, representation. */
function spec(field: Field): string {
  const status = field.req === true ? 'M' : 'C';
  if (field.composite !== undefined) {
    return `${field.id} ${status} [${field.composite.map(spec).join(', ')}]`;
  }
  const kind = { AN: 'an', A: 'a', R: 'n' }[field.type as 'AN' | 'A' | 'R'];
  const length = field.min === field.max ? `${field.max}` : `..${field.max}`;
  return `${field.id} ${status} ${kind}${length}`;
}

describe('CONTRL pack (WP-308a)', () => {
  it('AC3 Q-258 Q-276 validates against the grammar schema, loads, and matches its manifest', () => {
    expect(compiled()).toBeDefined();
    const sha256 = (path: string) => createHash('sha256').update(read(path)).digest('hex');
    expect(manifest.files).toEqual(
      manifest.files.map(({ path }) => ({ path, sha256: sha256(path) })),
    );
    const onDisk = readdirSync(PACK, { recursive: true, withFileTypes: true })
      .filter((e) => e.isFile())
      .map((e) => join(e.parentPath, e.name).slice(PACK.length));
    expect(onDisk.sort()).toEqual(['manifest.json', ...manifest.files.map((f) => f.path)].sort());
    expect(manifest.messages).toEqual([doc.messageType]);
    expect(manifest.source).toMatchObject({
      document: 'TRADE/WP.4/R.1186',
      date: '1996-01-08',
      files: [
        {
          name: 'r1186.pdf',
          sha256: 'ccbab44590a6bc797ce50f4417272ffe1aef0d3a629c7bc0ff99a9a261c3412d',
        },
      ],
    });
  });

  it('AC3 REQ-GRM-015 the message, segments, groups, elements and components have names and descriptions', () => {
    const groups = (nodes: readonly StructureNode[]): StructureNode[] =>
      nodes.flatMap((n) => [n, ...groups(n.children ?? [])]);
    for (const node of groups(doc.structure ?? [])) {
      expect(node.description, JSON.stringify(node)).toBeTruthy();
      if (node.group !== undefined) expect(node.title).toBeTruthy();
    }
    const records = Object.values(doc.records ?? {});
    const fields = records.flatMap((r) => r.fields ?? []);
    for (const item of [doc, ...records, ...fields, ...fields.flatMap((f) => f.composite ?? [])]) {
      expect(item.title, JSON.stringify(item)).toBeTruthy();
      expect(item.description, JSON.stringify(item)).toBeTruthy();
    }
  });

  it('AC3 AC4 Q-258 the segment table is that of R.1186 section 4.3.1', () => {
    expect(outline(doc.structure ?? [])).toEqual([
      'UNH 1..1',
      'UCI 1..1',
      'SG1 0..999999',
      '  UCM 1..1',
      '  SG2 0..999',
      '    UCS 1..1',
      '    UCD 0..99',
      'SG3 0..999999',
      '  UCF 1..1',
      '  SG4 0..999999',
      '    UCM 1..1',
      '    SG5 0..999',
      '      UCS 1..1',
      '      UCD 0..99',
      'UNT 1..1',
    ]);
  });

  it('AC3 AC4 Q-258 each segment has the data elements of R.1186 section 5.2.3, in order', () => {
    const s011 = 'S011 C [0098 M n..3, 0104 C n..3]';
    const s009 = 'S009 M [0065 M an..6, 0052 M an..3, 0054 M an..3, 0051 M an..2, 0057 C an..6]';
    const tail = ['0085 C an..3', '0013 C a3', s011];
    const layout = Object.fromEntries(
      Object.entries(doc.records ?? {}).map(([tag, r]) => [tag, (r.fields ?? []).map(spec)]),
    );
    expect(layout).toEqual({
      UNH: ['0062 M an..14', s009, '0068 C an..35', 'S010 C [0070 M n..2, 0073 C a1]'],
      UCI: [
        '0020 M an..14',
        'S002 M [0004 M an..35, 0007 C an..4, 0008 C an..14]',
        'S003 M [0010 M an..35, 0007 C an..4, 0014 C an..14]',
        '0083 M an..3',
        ...tail,
      ],
      UCM: ['0062 M an..14', s009, '0083 M an..3', ...tail],
      UCS: ['0096 M n..6', '0085 C an..3'],
      UCD: ['0085 M an..3', s011.replace('S011 C', 'S011 M')],
      UCF: [
        '0048 M an..14',
        'S006 M [0040 M an..35, 0007 C an..4]',
        'S007 M [0044 M an..35, 0007 C an..4]',
        '0083 M an..3',
        ...tail,
      ],
      UNT: ['0074 M n..6', '0062 M an..14'],
    });
  });

  it('AC3 Q-258 the code lists of 0013, 0083 and 0085 are those of R.1186 section 5.5', () => {
    // The fields name the lists without `codes`, so a tenant without them can still write a CONTRL.
    const coded = Object.values(doc.records ?? {})
      .flatMap((r) => r.fields ?? [])
      .filter((f) => ['0013', '0083', '0085'].includes(f.id));
    for (const field of coded) {
      expect(field.codes).toBeUndefined();
      expect(field.description).toContain(`code list contrl_${field.id}`);
    }
    const codes = Object.fromEntries(lists.map((l) => [l.code, Object.keys(l.entries)]));
    expect(codes).toEqual({
      contrl_0013: ['UNA', 'UNB', 'UNE', 'UNG', 'UNH', 'UNT', 'UNZ'],
      contrl_0083: ['4', '7', '8'],
      contrl_0085: ['2', '7', ...Array.from({ length: 32 }, (_, i) => String(i + 12))],
    });
    for (const list of lists) {
      for (const entry of Object.values(list.entries)) expect(entry.meaning).toBeTruthy();
    }
  });

  it('AC3 Q-258 a CONTRL with functional groups and error locations round-trips through the codec', () => {
    const grammar = compiled();
    const message =
      "UNH+1+CONTRL:2:2:UN'UCI+IC1+A:14+B:14+7'UCF+G1+X+Y+7'UCM+M1+ORDERS:D:96A:UN+4'" +
      "UCS+3+15'UCS+4'UCD+39+3:1'UCM+M2+ORDERS:D:96A:UN+7+28+UNT'UNT+9+1'";
    const parsed = parseEdifactInterchange(
      new TextEncoder().encode(`UNB+UNOC:3+B:14+A:14+261223:1000+1'${message}UNZ+1+1'`),
      grammar,
    );
    expect(parsed.issues).toEqual([]);
    const tree = parsed.documents[0]?.tree;
    if (tree === undefined) throw new Error('no message');
    const validate = createFieldValidator({ codeLists: codeListLookup([]) });
    expect(validate(tree, grammar, { mode: 'serialize' })).toEqual([]);
    const written = serializeDocument(tree, grammar, { registry: createCodecRegistry() });
    expect(written.issues).toEqual([]);
    expect(new TextDecoder().decode(written.bytes)).toBe(message);
  });
});
