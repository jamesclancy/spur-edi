// WP-832 pure logic of the visual mapper's grammar panes: read and target references of a mapping
// graph resolved with the documentation the Monaco hover shows (AC1), required output markers
// (AC2), the qualifier filter printer and parser (AC3), unknown-path flagging and lazy children.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { URL as NodeURL } from 'node:url';
import { parsePath, printFieldAddress } from '@spur/edi-core';
import { fieldDocs } from '@spur/grammar/typegen';
import { type Expr, isParseFailure, type MappingGraph, printMapping } from '@spur/mapping-graph';
import { parseMapping } from '@spur/mapping-graph/parse';
import { describe, expect, it } from 'vitest';
import { hoverAt, type SideGrammar, type StudioGrammars } from '../src/lib/mappings/docs';
import {
  type FilteredStep,
  parseFilteredStep,
  printFilteredStep,
  type StepFilter,
  setStepFilter,
} from '../src/lib/mappings/filters';
import { type CandidateGrammar, resolveSide } from '../src/lib/mappings/grammars';
import {
  allHandles,
  graphRefs,
  handleChildren,
  requiredMarkers,
  resolveRef,
  unknownRefs,
} from '../src/lib/mappings/handles';
import { jsonOrderGrammar, ordersPack, packGrammar, SECTION_10_MAPPING } from './fixtures/grammars';

const side = (layer: unknown): SideGrammar => {
  const r = resolveSide(layer as CandidateGrammar);
  if (!r.ok) throw new Error(r.message);
  return r.side;
};
const grammars: StudioGrammars = { from: side(packGrammar), to: side(jsonOrderGrammar) };
const from = grammars.from as SideGrammar;
const to = grammars.to as SideGrammar;

const graphOf = (source: string): MappingGraph => {
  const g = parseMapping(source);
  if (isParseFailure(g)) throw new Error(g.reason);
  return g;
};
const section10 = graphOf(SECTION_10_MAPPING);

/** `**heading** title` and `Usage: x` out of the hover Markdown (docMarkdown). */
function hoverTitleUsage(markdown: string): { title?: string; usage?: string } {
  const [head = '', ...rest] = markdown.split('\n\n');
  const title = /^\*\*.*?\*\* (.*)$/.exec(head)?.[1]?.replace(/\\(.)/g, '$1');
  const usage = rest.find((b) => b.startsWith('Usage: '))?.slice('Usage: '.length);
  return { ...(title ? { title } : {}), ...(usage ? { usage } : {}) };
}

describe('WP-832 references of the section 10 graph (AC1)', () => {
  const refs = graphRefs(section10);

  it('REQ-GRM-018 AC1 finds every read and target path and field of the section 10 example', () => {
    const shown = refs.map((r) => `${r.role} ${r.kind} ${r.text}${r.field ? ` ${r.field}` : ''}`);
    expect(shown).toEqual(
      expect.arrayContaining([
        'read path BGM',
        'read field BGM 1004',
        'read path DTM[C507.2005=137]',
        'read field DTM[C507.2005=137] C507.2380',
        'read path SG25/LIN',
        'read path QTY[C186.6063=21]',
        'read field QTY[C186.6063=21] C186.6060',
        'read field SG25/LIN 1082',
        'read field SG25/LIN C212.7140',
        'target path header',
        'target field header orderNumber',
        'target field header orderDate',
        'target field header buyer.id',
        'target path lines',
        'target path line',
        'target field line lineNumber',
        'target field line item',
        'target field line quantity',
      ]),
    );
    expect(refs.every((r) => r.step > 0)).toBe(true);
  });

  it('REQ-GRM-018 AC1 every reference resolves with the title and usage the Monaco hover shows', () => {
    let hovered = 0;
    for (const ref of refs) {
      const g = ref.side === 'from' ? from : to;
      const node = resolveRef(g, ref);
      const name = `${ref.text} ${ref.field ?? ''}`;
      expect(node, name).not.toBeNull();
      expect(node?.title, name).toBeTruthy();
      const literal = ref.kind === 'path' ? ref.text : (ref.field ?? '');
      const at = SECTION_10_MAPPING.indexOf(`'${literal}'`);
      if (at < 0) {
        // An object key of a write has no string literal to hover; the hover's lookup answers it.
        const doc = fieldDocs(g.resolved, ref.text, literal, { codeLists: g.codeLists });
        expect({ title: node?.title, usage: node?.usage }, name).toEqual({
          title: doc?.title,
          usage: doc?.usage,
        });
        continue;
      }
      const hover = hoverAt(SECTION_10_MAPPING, at + 1, grammars);
      expect(hover, name).not.toBeNull();
      const expected = hoverTitleUsage(hover?.contents[0] ?? '');
      expect({ title: node?.title, usage: node?.usage }, name).toEqual({
        title: expected.title,
        usage: expected.usage,
      });
      hovered += 1;
    }
    expect(hovered).toBeGreaterThanOrEqual(12);
  });

  it('REQ-GRM-018 AC1 resolves relative paths and fields to their place in the tree', () => {
    const qty = refs.find((r) => r.kind === 'field' && r.field === 'C186.6060');
    expect(qty && resolveRef(from, qty)?.key).toBe('SG25/QTY#C186.6060');
    const line = refs.find((r) => r.kind === 'path' && r.text === 'line');
    expect(line && resolveRef(to, line)?.key).toBe('lines/line');
    const buyer = refs.find((r) => r.field === 'buyer.id');
    expect(buyer && resolveRef(to, buyer)?.key).toBe('header#buyer.id');
  });
});

describe('WP-832 required output markers (AC2)', () => {
  it('REQ-GRM-015 AC2 marks usage: required output fields and clears those a target writes', () => {
    const markers = requiredMarkers(to, graphRefs(section10));
    expect([...markers.keys()].sort()).toEqual([
      'header',
      'header#orderNumber',
      'lines',
      'lines/line',
    ]);
    expect([...markers.values()].every((m) => m === 'set')).toBe(true);
  });

  it('REQ-GRM-015 AC2 a required field no target writes keeps its marker', () => {
    const source = SECTION_10_MAPPING.replace('orderNumber: po,\n', '');
    const markers = requiredMarkers(to, graphRefs(graphOf(source)));
    expect(markers.get('header#orderNumber')).toBe('missing');
    expect(markers.get('header')).toBe('set');
    expect(requiredMarkers(to, []).get('lines')).toBe('missing');
  });
});

describe('WP-832 unknown paths (deliverable 3)', () => {
  it('REQ-GRM-018 flags read and target nodes whose path or field the grammar does not know', () => {
    const source = SECTION_10_MAPPING.replace(
      "inn.require('BGM', '1004')",
      "inn.require('BGX', '1004')",
    )
      .replace("item: lin.get('C212.7140')", "item: lin.get('C212.9999')")
      .replace("out.add('lines')", "out.add('rows')");
    const refs = graphRefs(graphOf(source));
    const unknown = unknownRefs(grammars, refs).map(
      (r) => `${r.text}${r.field ? ` ${r.field}` : ''}`,
    );
    expect(unknown).toEqual(
      expect.arrayContaining(['BGX', 'BGX 1004', 'SG25/LIN C212.9999', 'rows']),
    );
    expect(unknownRefs(grammars, graphRefs(section10))).toEqual([]);
  });
});

describe('WP-832 relative paths inside a scope (AC1)', () => {
  it('REQ-GRM-018 AC1 a relative path picks the node that shares the most of its scope', () => {
    // X sits in both A and B; inside a loop over B/Y, `y.one('X')` means B's X, though A's is first.
    const tie = side({
      ...(packGrammar as Record<string, unknown>),
      messageType: 'TIE',
      body: {
        ...ordersPack,
        messageType: 'TIE',
        structure: [
          { group: 'A', max: 9, children: [{ record: 'X', max: 1 }] },
          {
            group: 'B',
            max: 9,
            children: [
              { record: 'Y', max: 1 },
              { record: 'X', max: 1 },
            ],
          },
        ],
        records: {
          X: { title: 'Record X', fields: [{ id: 'F', type: 'AN' }] },
          Y: { title: 'Record Y', fields: [{ id: 'F', type: 'AN' }] },
        },
      },
    });
    const source = `import { defineMapping } from '@spur/mapping-sdk';

export default defineMapping({
  from: { editype: 'edifact', messageType: 'TIE' },
  to: { editype: 'edifact', messageType: 'TIE' },
  map(inn, ctx) {
    for (const y of inn.all('B/Y')) {
      const x = y.one('X');
      ctx.log.info(\`\${x?.get('F')}\`);
    }
    return ctx.newDoc();
  },
});
`;
    const ref = graphRefs(graphOf(source)).find((r) => r.kind === 'path' && r.text === 'X');
    expect(ref?.steps).toEqual(['B', 'Y', 'X']);
    expect(ref && resolveRef(tie, ref)?.key).toBe('B/X');
  });
});

describe('WP-832 lazy tree handles', () => {
  it('REQ-WEB-015 lists children on demand: structure from listCompletions, then fields', () => {
    const roots = handleChildren(from, 'from', null);
    expect(roots.map((n) => n.label)).toEqual(['UNH', 'BGM', 'DTM', 'SG2', 'SG25', 'UNS', 'UNT']);
    const bgm = roots.find((n) => n.label === 'BGM');
    expect(bgm?.hasChildren).toBe(true);
    const fields = bgm ? handleChildren(from, 'from', bgm) : [];
    expect(fields.map((f) => f.key)).toContain('BGM#1004');
    expect(fields.find((f) => f.key === 'BGM#1004')?.title).toBe('Document reference');
    const sg25 = roots.find((n) => n.label === 'SG25');
    expect(sg25 ? handleChildren(from, 'from', sg25).map((n) => n.key) : []).toEqual([
      'SG25/LIN',
      'SG25/QTY',
    ]);
    expect(allHandles(from, 'from').length).toBeGreaterThan(40);
  });
});

describe('WP-832 qualifier filters (AC3)', () => {
  const nad: FilteredStep = { name: 'NAD', filters: [{ field: '3035', op: '=', value: 'BY' }] };

  it('REQ-WEB-015 AC3 a filter prints as SEG[field=value] and parses back to the same filter', () => {
    expect(printFilteredStep(nad)).toBe('NAD[3035=BY]');
    expect(parseFilteredStep('NAD[3035=BY]')).toEqual(nad);
    const cases: FilteredStep[] = [
      { name: 'DTM', filters: [{ field: 'C507.2005', op: '=', value: '137' }] },
      { name: 'NAD', filters: [{ field: 'C516[1].5025', op: '!=', value: 'a]b' }] },
      { name: 'QTY', filters: [{ field: '6063', op: '=', value: "it's" }] },
      {
        name: 'X',
        filters: [
          { field: 'f', op: '=', value: '' },
          { field: 'g', op: '=', value: '=1' },
        ],
      },
    ];
    for (const step of cases) {
      const text = printFilteredStep(step);
      expect(parseFilteredStep(text)).toEqual(step);
      // The runtime path parser (section 9) reads the same filter.
      const runtime = parsePath(text).steps[0];
      expect(runtime?.name).toBe(step.name);
      expect(runtime?.filters.map((f) => f.value)).toEqual(step.filters.map((f) => f.value));
      expect(runtime?.filters.map((f) => f.op)).toEqual(step.filters.map((f) => f.op));
    }
    expect(parseFilteredStep('NAD[3035=BY')).toBeNull();
    expect(parseFilteredStep('NAD[C507]')).toBeNull();
    // Digits alone are an index, as the runtime reads them.
    expect(parseFilteredStep('NAD[3035]')).toEqual({ name: 'NAD', filters: [], index: 3035 });
    expect(parsePath('NAD[3035]').steps[0]?.index).toBe(3035);
  });

  it('REQ-WEB-015 AC3 quoting: leading quotes and spaces round-trip exactly', () => {
    const values = ["'x", '"x', ' x', 'x ', ' ', "a'b", '=x', 'a b'];
    for (const value of values) {
      const step: FilteredStep = { name: 'NAD', filters: [{ field: '3035', op: '=', value }] };
      const text = printFilteredStep(step);
      expect(parseFilteredStep(text), text).toEqual(step);
      expect(parsePath(text).steps[0]?.filters[0]?.value, text).toBe(value);
    }
    // A leading quote is never written bare: the runtime would read an unclosed quoted literal.
    expect(printFilteredStep({ name: 'N', filters: [{ field: 'f', op: '=', value: "'x" }] })).toBe(
      `N[f="'x"]`,
    );
    expect(printFilteredStep({ name: 'N', filters: [{ field: 'f', op: '=', value: '"x' }] })).toBe(
      `N[f='"x']`,
    );
    // Bare values keep their spaces.
    expect(parseFilteredStep('N[f= x ]')?.filters[0]?.value).toBe(' x ');
  });

  it('REQ-WEB-015 AC3 a step keeps its index and its other filters through an edit', () => {
    const steps: Array<[string, FilteredStep]> = [
      ['NAD[2]', { name: 'NAD', filters: [], index: 2 }],
      ['NAD[last]', { name: 'NAD', filters: [], index: 'last' }],
      ['NAD[3035=BY][2]', { ...nad, index: 2 }],
      [
        'NAD[3035=BY][C082.3039!=X][last]',
        {
          name: 'NAD',
          filters: [...nad.filters, { field: 'C082.3039', op: '!=', value: 'X' }],
          index: 'last',
        },
      ],
    ];
    for (const [text, step] of steps) {
      expect(parseFilteredStep(text), text).toEqual(step);
      expect(printFilteredStep(step)).toBe(text);
      const runtime = parsePath(text).steps[0];
      expect(runtime?.index, text).toBe(step.index);
      expect(runtime?.filters.length).toBe(step.filters.length);
    }
    // An index must be the last bracket, for the runtime and here: the editor refuses the step.
    expect(() => parsePath('NAD[2][3035=BY]')).toThrow();
    expect(parseFilteredStep('NAD[2][3035=BY]')).toBeNull();
    expect(parseFilteredStep('NAD[0]')).toBeNull();
    expect(parseFilteredStep('NAD[02]')).toBeNull();
    expect(() => setStepFilter('SG2/NAD[2][3035=BY]', nad.filters[0] as StepFilter)).toThrow();

    const edits: Array<[string, StepFilter, string]> = [
      ['SG2/NAD[2]', { field: '3035', op: '=', value: 'BY' }, 'SG2/NAD[3035=BY][2]'],
      ['SG2/NAD[3035=SU][last]', { field: '3035', op: '=', value: 'DP' }, 'SG2/NAD[3035=DP][last]'],
      [
        "SG2[last]/NAD[C082.3039='X'][3035=SU][1]",
        { field: '3035', op: '=', value: 'DP' },
        "SG2[last]/NAD[C082.3039='X'][3035=DP][1]",
      ],
      [
        "SG2/NAD[C082.3039='X'][last]",
        { field: '3035', op: '!=', value: 'BY' },
        "SG2/NAD[C082.3039='X'][3035!=BY][last]",
      ],
    ];
    for (const [before, filter, after] of edits) {
      expect(setStepFilter(before, filter)).toBe(after);
      // The edited path reads the same nodes apart from the edited filter.
      const a = parsePath(before).steps;
      const b = parsePath(after).steps;
      expect(b.slice(0, -1)).toEqual(a.slice(0, -1));
      const [lastA, lastB] = [a.at(-1), b.at(-1)];
      expect(lastB?.name).toBe(lastA?.name);
      expect(lastB?.index).toBe(lastA?.index);
      const others = (s: typeof lastA) =>
        s?.filters.filter((f) => printFieldAddress(f.address) !== filter.field);
      expect(others(lastB)).toEqual(others(lastA));
      expect(lastB?.filters.find((f) => f.value === filter.value)?.op).toBe(filter.op);
    }
  });

  it('REQ-WEB-015 AC3 the WP-830 parser reads the filtered path back from the printed script', () => {
    const path = setStepFilter('SG2/NAD', nad.filters[0] as FilteredStep['filters'][number]);
    expect(path).toBe('SG2/NAD[3035=BY]');
    const call: Expr = {
      kind: 'call',
      target: { kind: 'ref', path: ['inn'] },
      method: 'one',
      optional: false,
      args: [{ kind: 'lit', value: path }],
    };
    const graph: MappingGraph = {
      ...section10,
      body: [{ kind: 'bind', name: 'buyer', mutable: false, value: call }, ...section10.body],
    };
    const back = graphOf(printMapping(graph));
    const bound = back.body[0];
    const arg = bound?.kind === 'bind' && bound.value.kind === 'call' ? bound.value.args[0] : null;
    expect(arg).toEqual({ kind: 'lit', value: 'SG2/NAD[3035=BY]' });
    const text = arg?.kind === 'lit' ? String(arg.value) : '';
    expect(parseFilteredStep(text.split('/').at(-1) ?? '')).toEqual(nad);
    // Replacing the filter keeps the rest of the path.
    expect(setStepFilter('SG2/NAD[3035=SU]', { field: '3035', op: '=', value: 'DP' })).toBe(
      'SG2/NAD[3035=DP]',
    );
  });
});

describe('WP-832 parser loading (Q-970)', () => {
  it('REQ-WEB-015 no console source imports the parser entry outside a worker', () => {
    const root = new NodeURL('../src/', import.meta.url).pathname;
    const files: string[] = [];
    const walk = (dir: string) => {
      for (const name of readdirSync(dir)) {
        const full = join(dir, name);
        if (statSync(full).isDirectory()) walk(full);
        else if (/\.tsx?$/.test(name)) files.push(full);
      }
    };
    walk(root);
    const offenders = files.filter(
      (f) =>
        !f.endsWith('.worker.ts') && readFileSync(f, 'utf8').includes('@spur/mapping-graph/parse'),
    );
    expect(offenders).toEqual([]);
  });
});
