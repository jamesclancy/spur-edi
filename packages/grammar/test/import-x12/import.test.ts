import { describe, expect, it } from 'vitest';
import {
  type CompositeField,
  type Field,
  type GroupNode,
  grammarSource,
  importX12Definition,
  loadGrammar,
  parseGrammar,
  parseX12Template,
  type SimpleField,
  type StructureNode,
  validateGrammar,
  X12_ENVELOPE_SEGMENTS,
  x12EnvelopeRecords,
} from '../../src/index.ts';
import { type Draft, fixtures, problems, resolvePointer, sampleText, template } from './helpers.ts';

const X12_ENVELOPE = { kind: 'x12', documentStart: 'ST', documentEnd: 'SE' };

/** Record ids a structure names anywhere. */
function structureRecords(nodes: readonly StructureNode[], out: string[] = []): string[] {
  for (const node of nodes) {
    if (node.children !== undefined) structureRecords(node.children, out);
    else out.push(node.record);
  }
  return out;
}

/** The body nodes of an imported grammar: the TRANSACTION_SET children between ST and SE. */
function body(grammar: ReturnType<typeof importX12Definition>['grammar']): StructureNode[] {
  const fg = grammar.structure?.[1] as GroupNode;
  const ts = fg.children[1] as GroupNode;
  expect(ts.group).toBe('TRANSACTION_SET');
  return ts.children.slice(1, -1);
}

/** The first field of segment ZAA after importing a template whose ZAA has `element` only. */
function importElement(element: Record<string, unknown>, extra?: (t: Draft) => void): Field {
  const t = template((t) => {
    t.segments.ZAA.elements = [element];
    extra?.(t);
  });
  return importX12Definition(t).grammar.records?.ZAA?.fields?.[0] as Field;
}

describe('WP-114 AC1 valid templates load through grammar.v1.json', () => {
  for (const { name, template: t } of fixtures('valid-')) {
    it(`AC1 REQ-GRM-001 REQ-GRM-012 ${name} passes validateGrammar, parseGrammar and loadGrammar`, () => {
      const { grammar } = importX12Definition(t);
      expect(validateGrammar(structuredClone(grammar))).toEqual(grammar);
      expect(parseGrammar(JSON.stringify(grammar), 'json')).toEqual(grammar);
      const ref = `x12/${grammar.messageType}@${grammar.version}` as const;
      expect(loadGrammar(ref, grammarSource([grammar])).compiled.grammar.editype).toBe('x12');
      for (const id of structureRecords(grammar.structure ?? [])) {
        expect(grammar.records).toHaveProperty([id]);
      }
      expect(grammar.envelope).toEqual(X12_ENVELOPE);
      expect(grammar.extends).toBeNull();
    });
  }

  it('AC1 REQ-GRM-012 wraps the body in ISA, GS group, ST group, SE, GE and IEA', () => {
    const { grammar } = importX12Definition(template());
    expect(structureRecords(grammar.structure ?? [])).toEqual([
      'ISA',
      'GS',
      'ST',
      'ZAA',
      'SE',
      'GE',
      'IEA',
    ]);
    expect(Object.keys(grammar.records ?? {})).toEqual([
      'ISA',
      'GS',
      'ST',
      'ZAA',
      'SE',
      'GE',
      'IEA',
    ]);
    const fg = grammar.structure?.[1] as GroupNode;
    const ts = fg.children[1] as GroupNode;
    // CR-028: ST01 and the X12 version now live in syntax, not in this group's documentation.
    expect(ts.group).toBe('TRANSACTION_SET');
    expect(grammar.syntax).toMatchObject({ transactionSetId: 'ZZ5', x12Version: '00501' });
  });
});

describe('WP-114 AC2 type mapping', () => {
  for (const type of ['AN', 'ID', 'R', 'DT', 'TM', 'B'] as const) {
    it(`AC2 section-9 ${type} maps one to one`, () => {
      expect(importElement({ id: 'ZAA01', type })).toEqual({ id: 'ZAA01', type });
    });
  }
  for (let n = 0; n <= 9; n += 1) {
    it(`AC2 section-9 N${n} becomes N with decimals ${n}`, () => {
      expect(importElement({ id: 'ZAA01', type: `N${n}` })).toEqual({
        id: 'ZAA01',
        type: 'N',
        decimals: n,
      });
    });
  }
  it('AC2 Q-034 req, min and max carry over', () => {
    expect(importElement({ id: 'ZAA01', type: 'AN', req: true, min: 2, max: 9 })).toMatchObject({
      req: true,
      min: 2,
      max: 9,
    });
    expect(importElement({ id: 'ZAA01', type: 'AN', req: false })).toMatchObject({ req: false });
  });
  it('AC2 Q-034 format carries over on DT and TM', () => {
    expect(importElement({ id: 'ZAA01', type: 'DT', format: 'CCYYMMDD' })).toMatchObject({
      format: 'CCYYMMDD',
    });
    expect(importElement({ id: 'ZAA01', type: 'TM', format: 'HHmmSS' })).toMatchObject({
      format: 'HHmmSS',
    });
  });
  it('AC2 Q-034 repeat carries over', () => {
    expect(importElement({ id: 'ZAA01', type: 'AN', repeat: 5 })).toMatchObject({ repeat: 5 });
  });
  it('AC2 REQ-CL-002 codes carries over', () => {
    const f = importElement({ id: 'ZAA01', type: 'ID', codes: 'zz_kind' }, (t) => {
      t.codeLists = { zz_kind: { name: 'Kind', entries: { A: { meaning: 'Demo A' } } } };
    });
    expect(f).toMatchObject({ codes: 'zz_kind' });
  });
  it('AC2 section-9 composite sub-elements carry over with their own types', () => {
    const f = importElement({
      id: 'ZAA01',
      req: true,
      repeat: 2,
      title: 'Demo pair',
      composite: [
        { id: 'ZAA01-01', type: 'N4', req: true, min: 1, max: 8, notes: 'Invented.' },
        { id: 'ZAA01-02', type: 'DT', format: 'YYMMDD', min: 6, max: 6 },
      ],
    }) as CompositeField;
    expect(f).toEqual({
      id: 'ZAA01',
      title: 'Demo pair',
      req: true,
      repeat: 2,
      composite: [
        { id: 'ZAA01-01', notes: 'Invented.', type: 'N', decimals: 4, req: true, min: 1, max: 8 },
        { id: 'ZAA01-02', type: 'DT', min: 6, max: 6, format: 'YYMMDD' },
      ],
    });
  });
});

describe('WP-114 AC3 loops become groups', () => {
  it('AC3 section-9 a loop is a group whose first child is its first segment, min 0 and max 1 by default', () => {
    const t = template((t) => {
      t.segments.ZAB = { elements: [{ id: 'ZAB01', type: 'AN' }] };
      t.structure.push({ loop: 'ZAB_LOOP', children: [{ segment: 'ZAB' }] });
    });
    const { grammar } = importX12Definition(t);
    const loop = body(grammar)[1] as GroupNode;
    expect(loop).toEqual({ group: 'ZAB_LOOP', children: [{ record: 'ZAB' }] });
    const compiled = loadGrammar('x12/ZZ_DEMO_UNIT@1', grammarSource([grammar])).compiled;
    const ts = compiled.structure.positions[1]?.children?.positions[1]?.children;
    const position = ts?.positions.find((p) => p.id === 'ZAB_LOOP');
    expect(position).toMatchObject({ kind: 'group', min: 0, max: 1, trigger: 'ZAB' });
  });

  it('AC3 section-9 a loop nested two deep gives the expected structure', () => {
    const nested = fixtures('valid-').find((f) => f.name === 'valid-nested-loops');
    const { grammar } = importX12Definition(nested?.template);
    const strip = (nodes: readonly StructureNode[]): unknown[] =>
      nodes.map((n) =>
        n.children === undefined
          ? { record: n.record, min: n.min, max: n.max }
          : { group: n.group, min: n.min, max: n.max, children: strip(n.children) },
      );
    expect(strip(body(grammar))).toEqual([
      { record: 'ZHD', min: 1, max: 1 },
      {
        group: 'ZPK_LOOP',
        min: 1,
        max: 99,
        children: [
          { record: 'ZPK', min: 1, max: 1 },
          {
            group: 'ZIT_LOOP',
            min: undefined,
            max: 999,
            children: [
              { record: 'ZIT', min: 1, max: 1 },
              { record: 'ZRF', min: undefined, max: 5 },
            ],
          },
        ],
      },
      { record: 'ZTT', min: 1, max: 1 },
    ]);
  });
});

describe('WP-114 AC4 documentation properties', () => {
  const doc = {
    title: 'Demo title',
    description: 'Demo **description**.',
    usage: 'recommended',
    example: 'DEMO',
    notes: 'Demo notes.',
    seeAlso: ['urn:spur:demo'],
    deprecated: { reason: 'Demo reason.' },
  };

  it('AC4 REQ-GRM-015 documentation on transaction set, loops, segments, elements and sub-elements carries over', () => {
    const t = template((t) => {
      Object.assign(t, doc);
      t.segments.ZAA = {
        ...doc,
        elements: [
          { id: 'ZAA01', ...doc, type: 'AN' },
          { id: 'ZAA02', ...doc, composite: [{ id: 'ZAA02-01', ...doc, type: 'AN' }] },
        ],
      };
      t.structure = [{ loop: 'ZAA_LOOP', ...doc, children: [{ segment: 'ZAA', ...doc }] }];
    });
    const { grammar } = importX12Definition(t);
    expect(grammar).toMatchObject(doc);
    const loop = body(grammar)[0] as GroupNode;
    expect(loop).toMatchObject(doc);
    expect(loop.children[0]).toMatchObject(doc);
    const record = grammar.records?.ZAA;
    expect(record).toMatchObject(doc);
    expect(record?.fields?.[0]).toMatchObject(doc);
    expect(record?.fields?.[1]).toMatchObject(doc);
    const composite = record?.fields?.[1] as CompositeField;
    expect(composite.composite[0]).toMatchObject(doc);
  });

  it('AC4 REQ-GRM-015 a description longer than 4,000 characters is a template error', () => {
    const long = 'x'.repeat(4001);
    expect(() =>
      importX12Definition(template((t) => (t.description = 'x'.repeat(4000)))),
    ).not.toThrow();
    const issues = problems(() =>
      importX12Definition(
        template((t) => {
          t.description = long;
          t.segments.ZAA.description = long;
        }),
      ),
    );
    expect(issues.map((i) => i.path)).toEqual(['/description', '/segments/ZAA/description']);
  });
});

describe('WP-114 AC5 code lists', () => {
  it('AC5 REQ-CL-002 code lists are emitted in the Q-031 format, sorted by code', () => {
    const t = template((t) => {
      t.segments.ZAA.elements = [{ id: 'ZAA01', type: 'ID', codes: 'zz_b' }];
      t.codeLists = {
        zz_b: {
          name: 'Demo B',
          entries: { Y: { meaning: 'Demo yes' }, N: { meaning: 'Demo no' } },
        },
        zz_a: { name: 'Demo A', entries: { '1': { meaning: 'Demo one' } } },
      };
    });
    const { grammar, codeLists } = importX12Definition(t);
    expect(codeLists).toEqual([
      {
        code: 'zz_a',
        name: 'Demo A',
        columns: ['meaning'],
        entries: { '1': { meaning: 'Demo one' } },
      },
      {
        code: 'zz_b',
        name: 'Demo B',
        columns: ['meaning'],
        entries: { Y: { meaning: 'Demo yes' }, N: { meaning: 'Demo no' } },
      },
    ]);
    const first = grammar.records?.ZAA?.fields?.[0] as SimpleField;
    const codes = first.codes;
    expect(codeLists.map((l) => l.code)).toContain(codes);
  });

  it('AC5 REQ-CL-002 a codes reference to an undefined list is a template error', () => {
    const issues = problems(() =>
      importX12Definition(
        template((t) => {
          t.segments.ZAA.elements = [{ id: 'ZAA01', type: 'ID', codes: 'zz_none' }];
        }),
      ),
    );
    expect(issues).toEqual([
      expect.objectContaining({
        path: '/segments/ZAA/elements/0/codes',
        keyword: 'codeListExists',
      }),
    ]);
  });
});

describe('WP-114 AC6 invalid templates', () => {
  for (const { name, template: t } of fixtures('invalid-')) {
    it(`AC6 ${name} throws GRAMMAR_INVALID naming every problem by JSON path`, () => {
      const issues = problems(() => importX12Definition(t));
      expect(issues.length).toBeGreaterThanOrEqual(2);
      for (const issue of issues) {
        // The pointer names a value in the template, or a missing key of an existing object.
        const parent = issue.path.slice(0, issue.path.lastIndexOf('/'));
        expect(
          resolvePointer(t, issue.path) ?? resolvePointer(t, parent),
          issue.path,
        ).toBeDefined();
      }
      expect(new Set(issues.map((i) => `${i.path} ${i.message}`)).size).toBe(issues.length);
    });
  }

  it('AC6 the named error cases each report at their own path', () => {
    const paths = (name: string): string[] => {
      const fixture = fixtures('invalid-').find((f) => f.name === name);
      return problems(() => importX12Definition(fixture?.template)).map((i) => i.path);
    };
    expect(paths('invalid-envelope-collision')).toEqual([
      '/segments/ST',
      '/structure/0/segment',
      '/structure/1/segment',
      '/structure/2/loop',
    ]);
    expect(paths('invalid-element-type')).toEqual([
      '/segments/ZAA/elements/0/type',
      '/segments/ZAA/elements/1/type',
      '/segments/ZAA/elements/2/type',
      '/segments/ZAA/elements/3/composite/0/type',
    ]);
    expect(paths('invalid-undefined-segment')).toContain('/structure/1/segment');
    expect(paths('invalid-undefined-code-list')).toContain('/segments/ZAA/elements/0/codes');
    expect(paths('invalid-duplicate-ids')).toEqual([
      '/segments/ZAA/elements/1/id',
      '/segments/ZAB/elements/0/composite/1/id',
      '/structure/1/loop',
      '/structure/2/loop',
    ]);
  });

  it('AC6 a value that is not an object is one problem at the root', () => {
    for (const input of [null, 'text', 42, []]) {
      expect(problems(() => importX12Definition(input))).toEqual([
        expect.objectContaining({ path: '' }),
      ]);
    }
  });

  it('AC6 hostile nesting fails with a depth problem, not a stack overflow', () => {
    let node: Record<string, unknown> = { segment: 'ZAA' };
    for (let i = 0; i < 200; i += 1) node = { loop: `ZL${i}`, children: [node] };
    const issues = problems(() => importX12Definition(template((t) => (t.structure = [node]))));
    expect(issues).toEqual([expect.objectContaining({ keyword: 'maxDepth' })]);
  });

  it('AC6 escapes "/" and "~" in paths and reports unknown keys one by one', () => {
    const issues = problems(() =>
      importX12Definition(
        template((t) => {
          t.segments['Z/~'] = { elements: [{ id: 'ZZZ01', type: 'AN' }] };
          t.segments.ZAA.extra = 1;
          t.segments.ZAA.other = 2;
        }),
      ),
    );
    expect(issues.map((i) => i.path)).toEqual([
      '/segments/ZAA/extra',
      '/segments/ZAA/other',
      '/segments/Z~1~0',
    ]);
  });

  it('AC6 wrong JSON types anywhere are reported without crashing the cross-checks', () => {
    expect(
      problems(() => importX12Definition({ segments: 'x', structure: 'y' })).length,
    ).toBeGreaterThan(3);
    const issues = problems(() =>
      importX12Definition(
        template((t) => {
          t.segments.ZAA.elements = [7, { id: 3, type: 'AN' }, { id: 'ZAA03', composite: 'x' }];
          t.segments.ZAB = { elements: 'none' };
          t.segments.ZAC = 5;
          t.structure = [
            9,
            { loop: 4, children: [{ segment: 'ZAA' }] },
            { loop: 'ZL', children: 'x' },
          ];
        }),
      ),
    );
    expect(issues.map((i) => i.path)).toEqual(
      expect.arrayContaining([
        '/segments/ZAA/elements/0',
        '/segments/ZAA/elements/1/id',
        '/segments/ZAA/elements/2/composite',
        '/segments/ZAB/elements',
        '/segments/ZAC',
        '/structure/0',
        '/structure/1/loop',
        '/structure/2/children',
      ]),
    );
  });

  it('AC6 parseX12Template returns the typed template when it is valid', () => {
    expect(parseX12Template(template()).transactionSet).toBe('ZZ5');
  });
});

describe('WP-114 AC7 canonical output', () => {
  for (const { name, template: t } of fixtures('valid-')) {
    it(`AC7 ${name} imports to deep-equal, byte-equal output twice`, () => {
      const first = importX12Definition(structuredClone(t));
      const second = importX12Definition(structuredClone(t));
      expect(second).toEqual(first);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    });
  }

  it('AC7 the output shares no objects with the template or with earlier output', () => {
    const t = template();
    const first = importX12Definition(t);
    (first.grammar.records?.ISA?.fields as Field[]).length = 0;
    expect(importX12Definition(t).grammar.records?.ISA?.fields).toHaveLength(16);
  });
});

describe('WP-114 AC8 envelope records match the x12 sample grammar', () => {
  const sample = parseGrammar(sampleText(), 'yaml');

  it('AC8 REQ-GRM-012 envelope records are deep-equal to the sample grammar', () => {
    const records = x12EnvelopeRecords();
    expect(Object.keys(records)).toEqual([...X12_ENVELOPE_SEGMENTS]);
    for (const id of X12_ENVELOPE_SEGMENTS) {
      expect(records[id], id).toEqual(sample.records?.[id]);
    }
  });

  it('AC8 REQ-GRM-012 imported grammars carry the same envelope records, syntax and envelope', () => {
    const { grammar } = importX12Definition(template());
    for (const id of X12_ENVELOPE_SEGMENTS) {
      expect(grammar.records?.[id], id).toEqual(sample.records?.[id]);
    }
    // CR-028: the set id and X12 version are the template's own; the rest equals the sample.
    const { transactionSetId: _id, x12Version: _version, ...syntax } = grammar.syntax ?? {};
    const { transactionSetId: _sid, x12Version: _sversion, ...sampleSyntax } = sample.syntax ?? {};
    expect(syntax).toEqual(sampleSyntax);
    expect(grammar.envelope).toEqual(sample.envelope);
  });
});

describe('WP-120 transaction set id and X12 version as grammar data (CR-028)', () => {
  const sample = parseGrammar(sampleText(), 'yaml');
  const transactionSet = (grammar: ReturnType<typeof importX12Definition>['grammar']) =>
    ((grammar.structure ?? [])[1] as GroupNode).children[1] as GroupNode;

  for (const [id, version] of [
    ['ZZ5', '00501'],
    ['ZZ7', '00401'],
  ] as const) {
    it(`AC3 REQ-GRM-012 CR-028 ST01 ${id} and X12 version ${version} go into syntax`, () => {
      const t = template((t) => {
        t.transactionSet = id;
        t.x12Version = version;
      });
      const { grammar } = importX12Definition(t);
      expect(grammar.syntax?.transactionSetId).toBe(id);
      expect(grammar.syntax?.x12Version).toBe(version);
      expect(validateGrammar(structuredClone(grammar))).toEqual(grammar);
    });
  }

  for (const { name, template: t } of fixtures('valid-')) {
    it(`AC3 REQ-GRM-012 CR-028 ${name} carries its template's set id and version in syntax`, () => {
      const { grammar } = importX12Definition(t);
      expect(grammar.syntax?.transactionSetId).toBe(t.transactionSet);
      expect(grammar.syntax?.x12Version).toBe(t.x12Version);
    });
  }

  it('AC3 Q-214 the TRANSACTION_SET group documentation no longer names the set id or version', () => {
    const t = template((t) => {
      t.transactionSet = 'ZZ7';
      t.x12Version = '00401';
    });
    const ts = transactionSet(importX12Definition(t).grammar);
    const text = JSON.stringify({ ...ts, children: undefined });
    expect(text).not.toContain('ZZ7');
    expect(text).not.toContain('00401');
    expect(ts.description).toBe('One ST..SE transaction set.');
    expect(ts.notes).toBe('Imported from a customer-supplied X12 definition (template version 1).');
  });

  it('AC4 Q-214 the imported ST01 field carries no ZZ1 example or demo-set note', () => {
    const { grammar } = importX12Definition(template());
    const st01 = grammar.records?.ST?.fields?.[0] as SimpleField;
    expect(st01.id).toBe('ST01');
    expect(st01.example).toBeUndefined();
    expect(st01.notes).toBe('The transaction set id; see `syntax.transactionSetId`.');
    expect(JSON.stringify(grammar.records?.ST)).not.toMatch(/ZZ1|demo/i);
    expect(x12EnvelopeRecords().ST).toEqual(grammar.records?.ST);
  });

  it('AC4 CR-028 the x12 sample sets both properties for its demo set, its ST01 docs generic', () => {
    expect(sample.syntax?.transactionSetId).toBe('ZZ1');
    expect(sample.syntax?.x12Version).toBe('00501');
    const st01 = sample.records?.ST?.fields?.[0] as SimpleField;
    expect(st01.example).toBeUndefined();
    expect(JSON.stringify(sample.records?.ST)).not.toMatch(/ZZ1|demo/i);
  });
});

describe('WP-118 envelope field rules match what the X12 codec reads (Q-216)', () => {
  const field = (record: 'ISA' | 'GS', id: string) =>
    (x12EnvelopeRecords()[record].fields as SimpleField[]).find((f) => f.id === id);

  it('REQ-GRM-004 Q-216 ISA02 and ISA04 are optional with max 10 and no min', () => {
    for (const id of ['ISA02', 'ISA04']) {
      const f = field('ISA', id);
      expect(f?.req, id).toBeUndefined();
      expect(f?.min, id).toBeUndefined();
      expect(f?.max, id).toBe(10);
    }
  });

  it('REQ-GRM-004 Q-216 ISA06 and ISA08 stay required with max 15 and no min', () => {
    for (const id of ['ISA06', 'ISA08']) {
      const f = field('ISA', id);
      expect(f?.req, id).toBe(true);
      expect(f?.min, id).toBeUndefined();
      expect(f?.max, id).toBe(15);
    }
  });

  it('REQ-GRM-004 Q-034 Q-216 ISA10 uses format HHmm (hour, minute)', () => {
    expect(field('ISA', 'ISA10')?.format).toBe('HHmm');
  });

  it('REQ-GRM-004 Q-223 GS05 uses format HHmm[SS[dd]] with min 4 and max 8', () => {
    const gs05 = field('GS', 'GS05');
    expect(gs05?.format).toBe('HHmm[SS[dd]]');
    expect([gs05?.min, gs05?.max]).toEqual([4, 8]);
  });

  it('AC4 REQ-GRM-012 Q-216 the sample grammar ISA and GS records equal the shipped records', () => {
    const sample = parseGrammar(sampleText(), 'yaml');
    const records = x12EnvelopeRecords();
    expect(sample.records?.ISA).toEqual(records.ISA);
    expect(sample.records?.GS).toEqual(records.GS);
  });

  it('AC3 REQ-GRM-012 Q-216 every valid template imports with the corrected envelope records', () => {
    const records = x12EnvelopeRecords();
    for (const { name, template: t } of fixtures('valid-')) {
      const { grammar } = importX12Definition(structuredClone(t));
      expect(grammar.records?.ISA, name).toEqual(records.ISA);
      expect(grammar.records?.GS, name).toEqual(records.GS);
    }
  });
});

describe('WP-118 Q-223 format limits in X12 templates', () => {
  it('Q-223 a template element format over the limits is a template error', () => {
    const issues = problems(() =>
      importElement({ id: 'ZAA01', type: 'TM', format: 'CCYY[MM][DD][HH][mm][SS]' }),
    );
    expect(issues).toContainEqual(
      expect.objectContaining({
        path: '/segments/ZAA/elements/0/format',
        message: '"CCYY[MM][DD][HH][mm][SS]" has more than 4 optional parts',
      }),
    );
  });

  it('Q-223 a punctuation-only optional part is a template error', () => {
    const issues = problems(() => importElement({ id: 'ZAA01', type: 'TM', format: 'HHmm[:]' }));
    expect(issues.map((i) => i.message)).toContain(
      '"HHmm[:]" has an optional part without a token',
    );
  });
});
