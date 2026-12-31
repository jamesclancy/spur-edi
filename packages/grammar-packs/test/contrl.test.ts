import { readFileSync } from 'node:fs';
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

// The invented CONTRL test grammar (WP-308a, Q-1095). The CONTRL pack transcribed from the UNECE
// document is not committed; this grammar keeps only its structure (tags, order, M/C status,
// representations and bare code values) in Spur's own wording.
const FILE = new URL('../test-grammars/edifact/CONTRL_22.yaml', import.meta.url);
const doc = parseGrammar(readFileSync(FILE, 'utf8'), 'yaml');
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

/** One field as id, M or C, representation. */
function spec(field: Field): string {
  const status = field.req === true ? 'M' : 'C';
  if (field.composite !== undefined) {
    return `${field.id} ${status} [${field.composite.map(spec).join(', ')}]`;
  }
  const kind = { AN: 'an', A: 'a', R: 'n' }[field.type as 'AN' | 'A' | 'R'];
  const length = field.min === field.max ? `${field.max}` : `..${field.max}`;
  return `${field.id} ${status} ${kind}${length}`;
}

describe('CONTRL test grammar (WP-308a, Q-1095)', () => {
  it('AC3 Q-258 Q-1095 validates against the grammar schema and loads as CONTRL_22@1', () => {
    expect(compiled()).toBeDefined();
    expect(doc).toMatchObject({ editype: 'edifact', messageType: 'CONTRL_22', version: 1 });
    expect(doc.title).toContain('invented');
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

  it('AC3 AC4 Q-258 the segment table has the CONTRL 2.2 layout', () => {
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

  it('AC3 AC4 Q-258 each segment has the CONTRL 2.2 data elements, in order', () => {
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

  it('AC3 Q-258 0013, 0083 and 0085 name their code lists without `codes` or meanings', () => {
    // The fields name the lists without `codes`, so a tenant without them can still write a CONTRL.
    const coded = Object.values(doc.records ?? {})
      .flatMap((r) => r.fields ?? [])
      .filter((f) => ['0013', '0083', '0085'].includes(f.id));
    expect(coded.length).toBeGreaterThan(0);
    for (const field of coded) {
      expect(field.codes).toBeUndefined();
      expect(field.description).toContain(`code list contrl_${field.id}`);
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
