import { compileMapping } from '@spur/script-runtime';
import * as fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  addWrite,
  isEditFailure,
  isParseFailure,
  LAYOUT_BLOCK_MAX_BYTES,
  type ListedStep,
  layoutBlockSchema,
  layoutChecksum,
  listSteps,
  type MappingGraph,
  moveStep,
  moveTargets,
  nodeKey,
  nodeKeys,
  type Point,
  type Positions,
  printLayoutBlock,
  printMapping,
  removeStep,
  resetPositions,
  setPositions,
  wrapValue,
} from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import { mappingScript } from './generate.ts';
import { graphOf, loadSample, SAMPLES, withoutSpans } from './helpers.ts';
import { keyedNodes } from './layout-nodes.ts';
import { MENU, script } from './move-scripts.ts';

// WP-924 (REQ-WEB-025, REQ-WEB-015, Q-1170): node positions in a `spur-layout` comment block at
// the end of the script. The property over compilation and sandbox runs (AC3) is in
// property.test.ts, in the WP-830 generate-and-compare job.

const propertyRuns = process.env.SPUR_PROPERTY_RUNS ? 200 : 100;

/** The source with a block on its own line at the end (the fixed place). */
const withBlock = (source: string, block: string): string => {
  const nl = source.includes('\r\n') ? '\r\n' : '\n';
  return source.endsWith('\n') ? `${source}${block}${nl}` : `${source}${nl}${block}`;
};

/** Positions for the first `n` modelled nodes of a graph. */
function somePositions(graph: MappingGraph, n = 3): Positions {
  const out: Record<string, Point> = {};
  keyedNodes(graph)
    .slice(0, n)
    .forEach((node, i) => {
      out[node.key] = { x: 10 * i, y: 20 - 20 * i };
    });
  return out;
}

const keysOf = (graph: MappingGraph) => keyedNodes(graph).map((n) => n.key);

/** The lines that differ between two texts: what a line diff removes and adds. */
function changedLines(before: string, after: string) {
  const a = before.split('\n');
  const b = after.split('\n');
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p += 1;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) {
    s += 1;
  }
  return { removed: a.slice(p, a.length - s), added: b.slice(p, b.length - s) };
}

const BLOCK_LINE = /^[ \t]*\/\* spur-layout v1 \{.*\} \*\/\r?$/;

/** Fails unless the only lines a line diff shows are block lines. */
function onlyBlockLines(before: string, after: string): void {
  const { removed, added } = changedLines(before, after);
  for (const line of [...removed, ...added]) expect(line).toMatch(BLOCK_LINE);
}

const sample = loadSample('edifact-orders-to-json').source;

describe('WP-924 deliverable 1 the block format', () => {
  it('WP-924 D1 a block is one comment of hashed keys and integer positions with a checksum', () => {
    const graph = graphOf(sample);
    const positions = somePositions(graph);
    const block = printLayoutBlock(positions, keysOf(graph));
    expect(block).toMatch(/^\/\* spur-layout v1 \{"nodes":\{.*\},"sum":"[0-9a-f]{8}"\} \*\/$/);
    expect(block.slice(2, -2)).not.toContain('*/');
    const payload = layoutBlockSchema.parse(
      JSON.parse(block.slice('/* spur-layout v1 '.length, -3)),
    );
    expect(payload.sum).toBe(layoutChecksum(JSON.stringify(payload.nodes)));
    for (const key of Object.keys(payload.nodes)) expect(key).toMatch(/^[0-9a-f]{16}$/);
  });

  it('WP-924 D1 the schema refuses extra fields, fractions and keys that are not hashes', () => {
    const sum = layoutChecksum('{}');
    expect(layoutBlockSchema.safeParse({ nodes: {}, sum }).success).toBe(true);
    expect(layoutBlockSchema.safeParse({ nodes: {}, sum, x: 1 }).success).toBe(false);
    expect(
      layoutBlockSchema.safeParse({ nodes: { '0123456789abcdef': [1.5, 2] }, sum }).success,
    ).toBe(false);
    expect(layoutBlockSchema.safeParse({ nodes: { 'BGM 1004': [1, 2] }, sum }).success).toBe(false);
    expect(layoutBlockSchema.safeParse({ nodes: { '0123456789abcdef': [1] }, sum }).success).toBe(
      false,
    );
  });
});

describe('WP-924 AC1 parse then print with the original gives the input bytes', () => {
  for (const name of SAMPLES) {
    it(`WP-924 AC1 REQ-WEB-015 the ${name} sample, with and without a block, LF and CRLF`, () => {
      const source = loadSample(name).source;
      for (const text of [source, source.replace(/\n/g, '\r\n')]) {
        const graph = graphOf(text);
        expect(graph.positions).toBeUndefined();
        expect(printMapping(graph, { original: text })).toBe(text);
        const blocked = withBlock(text, printLayoutBlock(somePositions(graph), keysOf(graph)));
        const parsed = graphOf(blocked);
        expect(parsed.layoutWarning).toBeUndefined();
        expect(parsed.positions).toEqual(somePositions(graph));
        expect(printMapping(parsed, { original: blocked })).toBe(blocked);
      }
    });
  }

  it(`WP-924 AC1 REQ-WEB-015 generated scripts with valid, malformed, hand-edited and misplaced blocks (${propertyRuns} cases)`, async () => {
    await fc.assert(
      fc.property(mappingScript, blockVariant, fc.nat(), (source, variant, pick) => {
        const graph = parseMapping(source);
        if (isParseFailure(graph)) return;
        const text = variant(source, graph, pick);
        const parsed = graphOf(text);
        expect(printMapping(parsed, { original: text })).toBe(text);
      }),
      { numRuns: propertyRuns },
    );
  }, 120_000);
});

/** A block of the kind a case picks, placed in a script whose graph is `graph`. */
type Variant = (source: string, graph: MappingGraph, pick: number) => string;
const goodBlock = (graph: MappingGraph, n: number) =>
  printLayoutBlock(somePositions(graph, n), keysOf(graph));
const valid: Variant = (source, graph, pick) => withBlock(source, goodBlock(graph, pick % 5));
/** A variant that changes the block's text. */
const edited =
  (change: (block: string) => string): Variant =>
  (source, graph, pick) =>
    withBlock(source, change(goodBlock(graph, (pick % 4) + 1)));
const VARIANTS: Variant[] = [
  valid,
  (source) => withBlock(source, '/* spur-layout v1 {"nodes": */'),
  edited((b) => b.replace(/\[(-?\d+),/, '[$1 7,')),
  edited((b) => b.replace(/\[(-?\d+),/, '[9$1,')),
  edited((b) => b.replace('v1', 'v2')),
  (source, graph, pick) => `/* spur-layout v1 {} */\n${valid(source, graph, pick)}`,
  (source, graph, pick) => `${valid(source, graph, pick)}// after\n`,
];
const blockVariant = fc.constantFrom(...VARIANTS);

describe('WP-924 AC2 setPositions and resetPositions change only the block', () => {
  it('WP-924 AC2 REQ-WEB-025 a first move adds only the block line', () => {
    const graph = graphOf(sample);
    const [first] = keysOf(graph);
    const moved = setPositions(graph, { [first as string]: { x: 40, y: 80 } }, keysOf(graph));
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const printed = printMapping(moved, { original: sample });
    onlyBlockLines(sample, printed);
    expect(changedLines(sample, printed).added).toHaveLength(1);
    expect(graphOf(printed).positions).toEqual({ [first as string]: { x: 40, y: 80 } });
  });

  it('WP-924 AC2 REQ-WEB-025 a later move rewrites only the block line, CRLF kept', () => {
    const crlf = sample.replace(/\n/g, '\r\n');
    const base = graphOf(crlf);
    const text = withBlock(crlf, printLayoutBlock(somePositions(base), keysOf(base)));
    const graph = graphOf(text);
    const key = keysOf(graph)[1] as string;
    const moved = setPositions(graph, { [key]: { x: 7.4, y: -3.6 } }, keysOf(graph));
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const printed = printMapping(moved, { original: text });
    const { removed, added } = changedLines(text, printed);
    expect([removed.length, added.length]).toEqual([1, 1]);
    onlyBlockLines(text, printed);
    expect(printed).not.toMatch(/(?<!\r)\n/);
    expect(graphOf(printed).positions?.[key]).toEqual({ x: 7, y: -4 });
  });

  it('WP-924 AC2 REQ-WEB-025 resetPositions removes the block line and nothing else', () => {
    const base = graphOf(sample);
    const text = withBlock(sample, printLayoutBlock(somePositions(base), keysOf(base)));
    const printed = printMapping(resetPositions(graphOf(text)), { original: text });
    expect(printed).toBe(sample);
    // With no block there is nothing to remove.
    expect(printMapping(resetPositions(base), { original: sample })).toBe(sample);
  });

  it('WP-924 AC2 moving every node back to no position removes the block', () => {
    const base = graphOf(sample);
    const positions = somePositions(base, 1);
    const text = withBlock(sample, printLayoutBlock(positions, keysOf(base)));
    const graph = graphOf(text);
    const cleared = setPositions(
      graph,
      Object.fromEntries(Object.keys(positions).map((k) => [k, null])),
      keysOf(graph),
    );
    if (isEditFailure(cleared)) throw new Error(cleared.reason);
    expect(printMapping(cleared, { original: text })).toBe(sample);
  });

  it('WP-924 AC2 resetPositions and a move replace a malformed block at the fixed place', () => {
    const text = withBlock(sample, '/* spur-layout v1 {oops} */');
    const graph = graphOf(text);
    expect(graph.layoutWarning).toBeDefined();
    expect(printMapping(resetPositions(graph), { original: text })).toBe(sample);
    const key = keysOf(graph)[0] as string;
    const moved = setPositions(graph, { [key]: { x: 1, y: 2 } }, keysOf(graph));
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const again = graphOf(printMapping(moved, { original: text }));
    expect(again.layoutWarning).toBeUndefined();
    expect(again.positions).toEqual({ [key]: { x: 1, y: 2 } });
  });

  it('WP-924 AC2 other edits never rewrite the block', () => {
    const base = graphOf(sample);
    const text = withBlock(sample, printLayoutBlock(somePositions(base), keysOf(base)));
    const graph = graphOf(text);
    const at = listSteps(graph).find((s) => !isEditFailure(removeStep(graph, s.at)))?.at;
    const edited = removeStep(graph, at as number[]);
    if (isEditFailure(edited)) throw new Error(edited.reason);
    const printed = printMapping(edited, { original: text });
    expect(printed.endsWith(text.slice(text.lastIndexOf('/* spur-layout')))).toBe(true);
  });

  it('WP-924 AC2 a position that is not a finite number is refused', () => {
    const graph = graphOf(sample);
    const key = keysOf(graph)[0] as string;
    expect(isEditFailure(setPositions(graph, { [key]: { x: Number.NaN, y: 0 } }, [key]))).toBe(
      true,
    );
    expect(isEditFailure(setPositions(graph, { [key]: { x: 0, y: 1e9 } }, [key]))).toBe(true);
  });

  it(`WP-924 AC2 REQ-WEB-025 random position changes change only block lines (${propertyRuns} cases)`, async () => {
    await fc.assert(
      fc.property(
        mappingScript,
        fc.boolean(),
        fc.array(
          fc.tuple(
            fc.nat(),
            fc.integer({ min: -5000, max: 5000 }),
            fc.integer({ min: -5000, max: 5000 }),
          ),
        ),
        fc.boolean(),
        (source, start, moves, reset) => {
          const base = parseMapping(source);
          if (isParseFailure(base)) return;
          const text = start ? valid(source, base, 3) : source;
          const graph = graphOf(text);
          const keys = keysOf(graph);
          if (keys.length === 0) return;
          const changes: Record<string, Point> = {};
          for (const [pick, x, y] of moves) changes[keys[pick % keys.length] as string] = { x, y };
          const moved = reset ? resetPositions(graph) : setPositions(graph, changes, keys);
          if (isEditFailure(moved)) throw new Error(moved.reason);
          const printed = printMapping(moved, { original: text });
          onlyBlockLines(text, printed);
          const again = graphOf(printed);
          expect(again.layoutWarning).toBeUndefined();
          expect(again.positions ?? {}).toEqual(moved.positions ?? {});
          expect(withoutSpans({ ...again, positions: {} })).toEqual(
            withoutSpans({ ...graph, positions: {} }),
          );
        },
      ),
      { numRuns: propertyRuns },
    );
  }, 120_000);
});

describe('WP-924 AC4 a block that cannot be used gives a warning, no positions and the same steps', () => {
  const base = graphOf(sample);
  const good = printLayoutBlock(somePositions(base), keysOf(base));
  const payload = good.slice('/* spur-layout v1 '.length, -3);
  const steps = withoutSpans(base).body;

  const check = (text: string, warning: RegExp) => {
    const graph = graphOf(text);
    expect(graph.layoutWarning).toMatch(warning);
    expect(graph.positions).toBeUndefined();
    expect(withoutSpans(graph).body).toEqual(steps);
    expect(printMapping(graph, { original: text })).toBe(text);
  };

  it('WP-924 AC4 a malformed block', () => {
    check(withBlock(sample, '/* spur-layout v1 {"nodes":{} */'), /not valid/);
    check(
      withBlock(sample, '/* spur-layout v1 {"nodes":{},"sum":"00000000","x":1} */'),
      /not valid/,
    );
    check(withBlock(sample, '/* spur-layout */'), /not valid/);
  });

  it('WP-924 AC4 a wrong checksum (a hand edit)', () => {
    check(withBlock(sample, good.replace(/\[(-?\d+),/, '[1$1,')), /by hand/);
  });

  it('WP-924 AC4 an unknown version', () => {
    check(withBlock(sample, `/* spur-layout v2 ${payload} */`), /version/);
  });

  it('WP-924 AC4 two blocks', () => {
    check(withBlock(sample, `${good}\n${good}`), /more than one/);
    check(`/* spur-layout v1 {} */\n${withBlock(sample, good)}`, /more than one/);
  });

  it('WP-924 AC4 a block over LAYOUT_BLOCK_MAX_BYTES', () => {
    const nodes: Record<string, [number, number]> = {};
    for (let i = 0; JSON.stringify(nodes).length < LAYOUT_BLOCK_MAX_BYTES; i++) {
      nodes[i.toString(16).padStart(16, '0')] = [i, i];
    }
    const text = JSON.stringify(nodes);
    check(
      withBlock(sample, `/* spur-layout v1 {"nodes":${text},"sum":"${layoutChecksum(text)}"} */`),
      /64 KiB/,
    );
  });

  it('WP-924 AC4 a marked block before the export, left as a comment', () => {
    const text = sample.replace('export default', `${good}\nexport default`);
    check(text, /end of the script/);
    expect(graphOf(text).preamble).toContain(good);
    // After the export, but with code text after it on its line or in a string: not the fixed place.
    check(`${sample.replace(/\n$/, '')} ${good}\n`, /end of the script/);
  });

  it('WP-924 AC4 the marker in a string or a line comment is not a block', () => {
    const text = sample.replace(
      'export default',
      "const s = '/* spur-layout v1 {} */';\n// spur-layout v1\nexport default",
    );
    expect(graphOf(text).layoutWarning).toBeUndefined();
  });
});

describe('WP-924 deliverable 5 LAYOUT_BLOCK_MAX_BYTES', () => {
  it('WP-924 D5 a rewrite over the cap drops the last nodes in step order and says how many', () => {
    expect(LAYOUT_BLOCK_MAX_BYTES).toBe(64 * 1024);
    const graph = graphOf(sample);
    const keys = Array.from({ length: 4000 }, (_, i) =>
      nodeKey({ kind: 'read', identity: { name: `n${i}` } }),
    );
    const changes = Object.fromEntries(keys.map((k, i) => [k, { x: -100000 - i, y: 100000 + i }]));
    const moved = setPositions(graph, changes, keys);
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const kept = Object.keys(moved.positions ?? {});
    expect(moved.positionsDropped).toBe(keys.length - kept.length);
    expect(moved.positionsDropped).toBeGreaterThan(0);
    expect(kept).toEqual(keys.slice(0, kept.length));
    const printed = printMapping(moved, { original: sample });
    const block = printed.slice(printed.indexOf('/* spur-layout'));
    expect(block.trimEnd().length).toBeLessThanOrEqual(LAYOUT_BLOCK_MAX_BYTES);
    expect(graphOf(printed).positions).toEqual(moved.positions);
    // The next move within the cap clears the report.
    const next = setPositions(moved, {}, keys.slice(0, 10));
    if (isEditFailure(next)) throw new Error(next.reason);
    expect(next.positionsDropped).toBeUndefined();
  });
});

describe('WP-924 AC5 node keys', () => {
  it('WP-924 AC5 keys are hashes of kind, identity and occurrence', () => {
    const read = (path: string, field?: string) => ({
      kind: 'read',
      identity: { address: field === undefined ? { path } : { path, field } },
    });
    const a = nodeKey(read('BGM', '1004'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(nodeKey(read('BGM', '1004'))).toBe(a);
    expect(nodeKey(read('BGM', '1225'))).not.toBe(a);
    expect(nodeKey(read('BGM'))).not.toBe(a);
    expect(nodeKey({ kind: 'target', identity: read('BGM', '1004').identity })).not.toBe(a);
    expect(nodeKey(read('BGM', '1004'), 1)).not.toBe(a);
    expect(nodeKeys([read('BGM', '1004'), read('DTM'), read('BGM', '1004')])).toEqual([
      a,
      nodeKey(read('DTM')),
      nodeKey(read('BGM', '1004'), 1),
    ]);
    // Names, calls and statements: the key ignores spans, layouts, notes and literal spellings.
    expect(nodeKey({ kind: 'variable', identity: { name: 'po' } })).not.toBe(
      nodeKey({ kind: 'variable', identity: { name: 'qty' } }),
    );
    const call = graphOf(sample).body.find((s) => s.kind === 'bind') as Extract<
      MappingGraph['body'][number],
      { kind: 'bind' }
    >;
    const { span: _s, layout: _l, note: _n, ...bare } = call;
    expect(nodeKey({ kind: 'code', identity: { step: call } })).toBe(
      nodeKey({ kind: 'code', identity: { step: bare } }),
    );
    expect(
      nodeKey({ kind: 'function', identity: { expr: { kind: 'lit', value: 16, raw: '0x10' } } }),
    ).toBe(nodeKey({ kind: 'function', identity: { expr: { kind: 'lit', value: 16 } } }));
  });

  it('WP-924 AC5 two nodes of the same kind with different identities get different keys (property)', async () => {
    await fc.assert(
      fc.property(
        fc.constantFrom('read', 'target', 'variable', 'function'),
        fc.string(),
        fc.string(),
        fc.option(fc.string()),
        (kind, p, q, field) => {
          fc.pre(p !== q);
          const identity = (path: string) => ({
            address: field === null ? { path } : { path, field },
          });
          expect(nodeKey({ kind, identity: identity(p) })).not.toBe(
            nodeKey({ kind, identity: identity(q) }),
          );
          expect(nodeKey({ kind, identity: { name: p } })).not.toBe(
            nodeKey({ kind, identity: { name: q } }),
          );
        },
      ),
      { numRuns: 500 },
    );
  });

  const MENU_ITEMS = MENU.map((_, i) => i);
  const sorted = (graph: MappingGraph) => [...keysOf(graph)].sort();

  it(`WP-924 AC5 keys stay the same across WP-921 step moves (${propertyRuns} cases)`, async () => {
    await fc.assert(
      fc.property(
        fc.array(fc.constantFrom(...MENU_ITEMS), { minLength: 2, maxLength: 7 }),
        fc.nat(),
        fc.nat(),
        (picks, pickStep, pickPlace) => {
          const graph = graphOf(script(picks.map((i) => MENU[i] as string[])));
          const draggable = listSteps(graph).filter(
            (s) => moveTargets(graph, s.at).allowed.length > 0,
          );
          const { at } = draggable[pickStep % draggable.length] as ListedStep;
          const { allowed } = moveTargets(graph, at);
          const moved = moveStep(graph, at, allowed[pickPlace % allowed.length] as number);
          if (isEditFailure(moved)) throw new Error(moved.reason);
          expect(sorted(moved)).toEqual(sorted(graph));
          // A node whose identity is unique keeps its key wherever its step goes.
          const unique = (g: MappingGraph) => {
            const nodes = keyedNodes(g);
            const count = new Map<string, number>();
            for (const n of nodes) count.set(nodeKey(n), (count.get(nodeKey(n)) ?? 0) + 1);
            return new Set(nodes.filter((n) => count.get(nodeKey(n)) === 1).map((n) => n.key));
          };
          expect(unique(moved)).toEqual(unique(graph));
          for (const key of unique(graph))
            expect(key).toBe(nodeKey(keyedNodes(graph).find((n) => n.key === key) as never));
        },
      ),
      { numRuns: propertyRuns },
    );
  });

  it('WP-924 AC5 Q-1211 the same read in two steps gets two keys, and each keeps its key across a move', () => {
    const graph = graphOf(
      script([["const v0 = inn.value('BGM', '1004');"], ["const w1 = inn.value('BGM', '1004');"]]),
    );
    const reads = (g: MappingGraph) =>
      new Map(
        keyedNodes(g)
          .filter(
            (n) => n.kind === 'read' && n.step.kind === 'bind' && /^[vw]\d$/.test(n.step.name),
          )
          .map((n) => [(n.step as { name: string }).name, n.key]),
      );
    const before = reads(graph);
    expect(before.size).toBe(2);
    expect(before.get('v0')).not.toBe(before.get('w1'));
    const at = listSteps(graph).find((s) => s.step.kind === 'bind' && s.step.name === 'v0')
      ?.at as number[];
    const to = (at.at(-1) as number) + 1;
    expect(moveTargets(graph, at).allowed).toContain(to);
    const moved = moveStep(graph, at, to);
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const names = listSteps(moved).flatMap((s) => (s.step.kind === 'bind' ? [s.step.name] : []));
    expect(names.indexOf('v0')).toBeGreaterThan(names.indexOf('w1'));
    expect(reads(moved)).toEqual(before);
  });

  it('WP-924 AC5 keys of other steps stay the same across a WP-922 drop and a WP-923 wrap', () => {
    const source = script([
      ["const v0 = inn.value('BGM', '1004');"],
      ["out.set('header', { a: 'x', b: inn.value('BGM', '1225') ?? '' });"],
      ["out.add('lines', { n: 'y' });"],
    ]);
    const graph = graphOf(source);
    const steps = listSteps(graph);
    const write = steps.find(
      (s) => s.step.kind === 'effect' && /header/.test(JSON.stringify(s.step)),
    );
    const other = (g: MappingGraph, edited: readonly number[]) => {
      const editedStep = listSteps(g).find((s) => s.at.join('.') === edited.join('.'))?.step;
      return keyedNodes(g)
        .filter((n) => n.step !== editedStep)
        .map((n) => n.key);
    };
    const at = write?.at as number[];
    const dropped = addWrite(graph, {
      scope: [],
      to: { path: 'header', field: 'a' },
      value: { kind: 'ref', path: ['v0'] },
      write: at,
      mode: 'replace',
    });
    if (isEditFailure(dropped)) throw new Error(dropped.reason);
    expect(other(dropped, at)).toEqual(other(graph, at));
    const wrapped = wrapValue(graph, {
      at,
      field: 'b',
      source: [],
      fn: { fn: 'fmt.pad', length: 8, char: '0', side: 'right' },
    });
    if (isEditFailure(wrapped)) throw new Error(wrapped.reason);
    expect(other(wrapped, at)).toEqual(other(graph, at));
  });

  it('WP-924 AC5 positions of removed nodes are dropped on the next rewrite', () => {
    const base = graphOf(sample);
    const positions = somePositions(base, 100);
    const text = withBlock(sample, printLayoutBlock(positions, keysOf(base)));
    const graph = graphOf(text);
    const at = listSteps(graph).find((s) => !isEditFailure(removeStep(graph, s.at)))
      ?.at as number[];
    const removed = removeStep(graph, at);
    if (isEditFailure(removed)) throw new Error(removed.reason);
    // The remove alone keeps the block as it was.
    expect(removed.positions).toEqual(graph.positions);
    const live = keysOf(removed);
    const gone = Object.keys(positions).filter((k) => !live.includes(k));
    expect(gone.length).toBeGreaterThan(0);
    const moved = setPositions(removed, { [live[0] as string]: { x: 5, y: 5 } }, live);
    if (isEditFailure(moved)) throw new Error(moved.reason);
    const again = graphOf(printMapping(moved, { original: text }));
    for (const k of gone) expect(again.positions).not.toHaveProperty(k);
    expect(Object.keys(again.positions ?? {})).toHaveLength(
      Object.keys(positions).length - gone.length,
    );
  });
});

// Review of #55, required change 1: a key that is not a hash could close the comment and inject
// code. Keys are checked on write, and no printer path writes a key or position the schema would
// refuse, so the block never holds `*/`.
describe('WP-924 D1 AC3 a key that is not a hash never reaches the script', () => {
  const EVIL = '*/;globalThis.pwned=1;/*';
  const inside = (printed: string): string => {
    const start = printed.lastIndexOf('/* spur-layout');
    return start < 0 ? '' : printed.slice(start + 2, printed.indexOf('*/', start + 2) + 2);
  };
  // Fails when a printed script holds a comment end inside its block or compiles to the injected code.
  const safe = async (printed: string) => {
    expect(printed).not.toContain('pwned');
    const block = inside(printed);
    if (block !== '') expect(block.slice(0, -2)).not.toContain('*/');
    const compiled = await compileMapping({ entry: { path: 'mapping.ts', source: printed } });
    expect(compiled.ok).toBe(true);
    if (compiled.ok) expect(compiled.compiledJs).not.toContain('pwned');
    expect(isParseFailure(parseMapping(printed))).toBe(false);
  };

  it('WP-924 D1 AC3 setPositions refuses the `*/` key from the review and any key that is not 16 hex digits', () => {
    const graph = graphOf(sample);
    const good = keysOf(graph)[0] as string;
    for (const bad of [EVIL, 'BGM 1004', good.toUpperCase(), `${good}0`]) {
      expect(isEditFailure(setPositions(graph, { [bad]: { x: 1, y: 2 } }, [bad]))).toBe(true);
      expect(isEditFailure(setPositions(graph, { [bad]: { x: 1, y: 2 } }, [good]))).toBe(true);
      expect(isEditFailure(setPositions(graph, {}, [good, bad]))).toBe(true);
    }
  });

  it('WP-924 D1 AC3 no printer path writes a bad key or position, with or without the original', async () => {
    const graph = graphOf(sample);
    const good = keysOf(graph)[0] as string;
    const positions = {
      [EVIL]: { x: 1, y: 2 },
      'not a key': { x: 3, y: 4 },
      [good]: { x: 5, y: 6 },
      [keysOf(graph)[1] as string]: { x: 0.5, y: 1e9 },
    };
    const forged: MappingGraph = { ...graph, positions };
    for (const printed of [printMapping(forged, { original: sample }), printMapping(forged)]) {
      await safe(printed);
      expect(graphOf(printed).positions).toEqual({ [good]: { x: 5, y: 6 } });
    }
    const block = printLayoutBlock(positions);
    expect(block.slice(2, -2)).not.toContain('*/');
    expect(block).not.toContain('pwned');
    // With only bad keys, no block is written at all.
    const onlyBad: MappingGraph = { ...graph, positions: { [EVIL]: { x: 1, y: 2 } } };
    expect(printMapping(onlyBad, { original: sample })).toBe(sample);
    expect(printMapping(onlyBad)).toBe(printMapping(graph));
  });
});

describe('WP-924 AC6 printing without the original keeps the block', () => {
  it('WP-924 AC6 REQ-WEB-015 the library style prints the block, and print-parse-print is a fixed point', () => {
    const base = graphOf(sample);
    const positions = somePositions(base);
    const graph = graphOf(withBlock(sample, printLayoutBlock(positions, keysOf(base))));
    const printed = printMapping(graph);
    expect(printed).toMatch(/\}\);\n\/\* spur-layout v1 \{.*\} \*\/\n$/);
    const again = graphOf(printed);
    expect(again.positions).toEqual(positions);
    expect(printMapping(again)).toBe(printed);
    expect(withoutSpans(graphOf(printMapping(again)))).toEqual(withoutSpans(again));
    // No positions: nothing after the export, as before.
    expect(printMapping(base).endsWith('});\n')).toBe(true);
    expect(printMapping(resetPositions(graph)).endsWith('});\n')).toBe(true);
  });

  it(`WP-924 AC6 the fixed point holds for generated scripts with a block (${propertyRuns} cases)`, async () => {
    await fc.assert(
      fc.property(mappingScript, fc.nat(), (source, pick) => {
        const base = parseMapping(source);
        if (isParseFailure(base)) return;
        const graph = graphOf(valid(source, base, pick));
        const printed = printMapping(graph);
        const again = graphOf(printed);
        // A block with no positions is not printed again.
        expect(again.positions ?? {}).toEqual(graph.positions ?? {});
        expect(printMapping(again)).toBe(printed);
      }),
      { numRuns: propertyRuns },
    );
  }, 120_000);
});
