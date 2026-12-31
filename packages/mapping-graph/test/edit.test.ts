import { compileMapping, createQuickJsRuntime } from '@spur/script-runtime';
import { runMappingTests } from '@spur/script-runtime/test-bench';
import * as fc from 'fast-check';
import { afterAll, describe, expect, it } from 'vitest';
import {
  addLoop,
  addVariable,
  addWrite,
  canMoveStep,
  canRemoveStep,
  type EditResult,
  type Expr,
  isEditFailure,
  listSteps,
  type MappingGraph,
  moveStep,
  movesOff,
  orderUses,
  printMapping,
  printStep,
  readField,
  removeStep,
  type Step,
  type StepPath,
  stepsIn,
  writeState,
} from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import {
  ALL_SAMPLE_GRAMMARS,
  behaviour,
  closeSandbox,
  graphOf,
  loadSample,
  mapping,
  SAMPLES,
  scopeErrors,
  withoutSpans,
} from './helpers.ts';

// WP-833 deliverable 1: edit operations on the graph. Each returns a new graph (or a failure that
// says why), never edits text, and never changes the graph it is given.

const SECTION_10 = loadSample('edifact-orders-to-json');
const section10 = () => graphOf(SECTION_10.source);

/** The graph of a successful edit; fails the test with the reason otherwise. */
function ok(result: EditResult): MappingGraph {
  if (isEditFailure(result)) throw new Error(`edit refused: ${result.reason}`);
  return result;
}

const printedLines = (graph: MappingGraph) => printMapping(graph).split('\n');

async function compiles(graph: MappingGraph): Promise<void> {
  const result = await compileMapping({
    entry: { path: 'mapping.ts', source: printMapping(graph) },
  });
  expect(result.ok, JSON.stringify(result)).toBe(true);
}

/** parse(print(g)) equals g, source spans aside (AC5). */
function roundTrips(graph: MappingGraph): void {
  const again = parseMapping(printMapping(graph));
  if ('reason' in again) throw new Error(`the printed script does not parse: ${again.reason}`);
  expect(withoutSpans(again)).toEqual(withoutSpans(graph));
}

/** Runs the section 10 sample's test cases on a graph; every case must pass. */
async function passesSection10Cases(graph: MappingGraph): Promise<void> {
  const report = await runMappingTests({
    mapping: { source: printMapping(graph), from: SECTION_10.from, to: SECTION_10.to },
    cases: SECTION_10.cases,
    grammars: ALL_SAMPLE_GRAMMARS,
    runtime: createQuickJsRuntime(),
  });
  expect(report.compileErrors).toEqual([]);
  const failed = report.cases.filter((c) => !c.passed);
  expect(failed, JSON.stringify(failed, null, 2)).toEqual([]);
  expect(report.cases).toHaveLength(SECTION_10.cases.length);
}

/** `readField` that must succeed. */
function read(graph: MappingGraph, scope: StepPath, path: string, field: string) {
  const value = readField(graph, scope, { path, field });
  if (isEditFailure(value)) throw new Error(value.reason);
  return value;
}

describe('WP-833 AC2 a field dragged onto an output field adds a write', () => {
  const to = { path: 'header', field: 'orderNumber' };

  it('WP-833 AC2 REQ-WEB-015 Q-1011 BGM 1004 onto header orderNumber joins the existing header write', async () => {
    const before = section10();
    const value = read(before, [], 'BGM', '1004');
    const after = ok(addWrite(before, { scope: [], to, value, mode: 'replace' }));
    expect(listSteps(after)).toHaveLength(listSteps(before).length);
    const header = printStep(after.body[3] as never);
    expect(header).toContain("  orderNumber: inn.value('BGM', '1004'),\n  orderDate:");
    expect(header).toContain('buyer: {');
    expect(after.body[3]?.span).toBeUndefined();
    expect(after.body[2]?.span).toEqual(before.body[2]?.span);
    expect(before).toEqual(section10());
    await compiles(after);
    await passesSection10Cases(after);
  });

  it('WP-833 AC2 REQ-WEB-015 onto a record no write in the scope writes yet adds one write step before the return', async () => {
    const before = ok(removeStep(section10(), [3]));
    const after = ok(addWrite(before, { scope: [], to, value: read(before, [], 'BGM', '1004') }));
    expect(listSteps(after)).toHaveLength(listSteps(before).length + 1);
    expect(printStep(after.body.at(-2) as never)).toBe(
      "out.set('header', {\n  orderNumber: inn.value('BGM', '1004'),\n});",
    );
    expect(after.body.at(-1)?.kind).toBe('return');
    await compiles(after);
    roundTrips(after);
  });

  it('WP-833 AC2 a composite output field writes a nested object, merged into one already there', () => {
    const lit = { kind: 'lit' as const, value: 'X' };
    const merged = ok(
      addWrite(section10(), {
        scope: [],
        to: { path: 'header', field: 'buyer.id' },
        value: lit,
        mode: 'replace',
      }),
    );
    expect(printStep(merged.body[3] as never)).toContain("buyer: {\n    id: 'X',\n  },\n});");
    const added = ok(
      addWrite(section10(), { scope: [], to: { path: 'header', field: 'ship.to' }, value: lit }),
    );
    expect(printStep(added.body[3] as never)).toContain("  ship: {\n    to: 'X',\n  },\n});");
    const fresh = ok(removeStep(section10(), [3]));
    const nested = ok(
      addWrite(fresh, { scope: [], to: { path: 'header', field: 'buyer.id' }, value: lit }),
    );
    expect(printStep(nested.body.at(-2) as never)).toBe(
      "out.set('header', {\n  buyer: {\n    id: 'X',\n  },\n});",
    );
  });

  it('WP-833 AC2 a write needs an output document, visible names and a real field name', () => {
    const lit = { kind: 'lit' as const, value: 1 };
    const none = graphOf(mapping("    const po = inn.value('BGM', '1004');\n    return;"));
    const refused = addWrite(none, { scope: [], to, value: lit });
    expect(isEditFailure(refused) && refused.reason).toMatch(/output document/);
    // `lin` is the loop's item: it is not visible after the loop.
    const outside = addWrite(section10(), { scope: [], to, value: { kind: 'ref', path: ['lin'] } });
    expect(isEditFailure(outside) && outside.reason).toMatch(/lin/);
    expect(isEditFailure(addWrite(section10(), { scope: [9], to, value: lit }))).toBe(true);
    const empty = addWrite(section10(), { scope: [], to: { path: '', field: 'x' }, value: lit });
    expect(isEditFailure(empty)).toBe(true);
    // `__proto__:` in an object literal sets the prototype, so the field would silently not be written.
    for (const field of ['__proto__', 'buyer.__proto__', '__proto__.id']) {
      const proto = addWrite(section10(), { scope: [], to: { path: 'header', field }, value: lit });
      expect(isEditFailure(proto) && proto.reason, field).toMatch(/__proto__/);
    }
  });
});

afterAll(closeSandbox);

describe('WP-833 Q-1011 joining an existing write never drops a field the user did not touch', () => {
  const NEW = { kind: 'lit' as const, value: 'NEW' };
  /** A mapping whose header write passes `buyer` as `buyer`, inside a loop when `inLoop`. */
  const headerWith = (buyer: string, inLoop = false): MappingGraph => {
    const write = `out.${inLoop ? 'add' : 'set'}('header', { orderNumber: 'X', buyer: ${buyer} });`;
    const body = inLoop
      ? `    for (const sg of inn.all('SG25')) {\n      ${write}\n    }`
      : `    ${write}`;
    return graphOf(
      mapping(
        `    const b = { id: 'A', name: 'N' };\n    const out = ctx.newDoc();\n${body}\n    return out;`,
      ),
    );
  };
  /** The header record the script returns, run in the sandbox. */
  const header = async (graph: MappingGraph) => {
    const result = await behaviour(printMapping(graph));
    if (!result.compiled) throw new Error('does not compile');
    const tree = JSON.stringify(result.outputs);
    return JSON.parse(tree)[0].tree.c.find((n: { rec: string }) => n.rec === 'header').f;
  };

  const NOT_LITERALS: Array<[string, string]> = [
    ['a variable', 'b'],
    ['a call', "ctx.state.get('ns', 'buyer')"],
    ['an array', "[{ id: 'A', name: 'N' }]"],
    ['a spread', "{ ...b, name: 'N' }"],
  ];

  for (const [what, buyer] of NOT_LITERALS) {
    it(`WP-833 Q-1011 top level: a composite passed as ${what} is not merged into; a separate set writes the field`, () => {
      const before = headerWith(buyer);
      const after = ok(
        addWrite(before, { scope: [], to: { path: 'header', field: 'buyer.code' }, value: NEW }),
      );
      expect(withoutSpans(after).body[2]).toEqual(withoutSpans(before).body[2]);
      expect(printStep(after.body[3] as never)).toBe(
        "out.set('header', {\n  buyer: {\n    code: 'NEW',\n  },\n});",
      );
      expect(after.body.at(-1)?.kind).toBe('return');
      roundTrips(after);
    });

    it(`WP-833 Q-1011 in a loop: a composite passed as ${what} is refused, since a second add would add a record`, () => {
      const before = headerWith(buyer, true);
      const refused = addWrite(before, {
        scope: [2],
        to: { path: 'header', field: 'buyer.code' },
        value: NEW,
      });
      expect(isEditFailure(refused) && refused.reason).toMatch(/buyer.*code view/);
    });
  }

  it('WP-833 Q-1011 the separate set keeps every other field of the composite at run time', async () => {
    for (const buyer of ['b', "[{ id: 'A', name: 'N' }]", "{ ...b, name: 'N' }"]) {
      const before = headerWith(buyer);
      expect(await header(before), buyer).toEqual({
        orderNumber: 'X',
        buyer: { id: 'A', name: 'N' },
      });
      const to = { path: 'header', field: 'buyer.code' };
      const after = ok(addWrite(before, { scope: [], to, value: NEW }));
      expect(await header(after), buyer).toEqual({
        orderNumber: 'X',
        buyer: { id: 'A', name: 'N', code: 'NEW' },
      });
    }
  });

  // #429 review follow-up (WP-834): the separate set goes straight after the targeted write. At
  // the end of the scope it was skipped by an early return between them, and overrode a later
  // step that sets the same sub-field.
  const BUYER_CODE = { path: 'header', field: 'buyer.code' };
  it('WP-834 Q-1011 the separate set goes straight after the targeted write, so an early return still has the field', async () => {
    const before = graphOf(
      mapping(
        [
          "    const b = { id: 'A', name: 'N' };",
          '    const out = ctx.newDoc();',
          "    out.set('header', { orderNumber: 'X', buyer: b });",
          "    if (inn.value('BGM', '1004') !== 'never') return out;",
          "    out.set('trailer', { done: 'yes' });",
          '    return out;',
        ].join('\n'),
      ),
    );
    const after = ok(addWrite(before, { scope: [], to: BUYER_CODE, value: NEW, write: [2] }));
    // Run in the sandbox: the input's BGM 1004 is not 'never', so the early return is taken.
    expect(await header(after)).toEqual({
      orderNumber: 'X',
      buyer: { id: 'A', name: 'N', code: 'NEW' },
    });
    expect(printStep(after.body[3] as never)).toBe(
      "out.set('header', {\n  buyer: {\n    code: 'NEW',\n  },\n});",
    );
    expect(withoutSpans(after).body.filter((_, i) => i !== 3)).toEqual(withoutSpans(before).body);
  });

  it('WP-834 Q-1011 the separate set sees only the names visible right after its write', async () => {
    const lines = (late: string) =>
      [
        "    const b = { id: 'A' };",
        '    const out = ctx.newDoc();',
        "    out.set('header', { orderNumber: 'X', buyer: b });",
        late,
        '    return out;',
      ].join('\n');
    const value = { kind: 'ref' as const, path: ['late'] };
    const g = graphOf(mapping(lines("    const late = inn.value('BGM', '1004');")));
    const r = addWrite(g, { scope: [], to: BUYER_CODE, value, write: [2] });
    expect(isEditFailure(r) && r.reason).toMatch(/late/);
    // The same drop where `late` comes first is accepted and runs.
    const early = graphOf(
      mapping(
        lines('').replace('    const b', "    const late = inn.value('BGM', '1004');\n    const b"),
      ),
    );
    const after = ok(addWrite(early, { scope: [], to: BUYER_CODE, value, write: [3] }));
    expect(await header(after)).toEqual({ orderNumber: 'X', buyer: { id: 'A', code: 'PO-1' } });
  });

  it('WP-834 Q-1011 the separate set never overrides a later step that sets the same sub-field', async () => {
    const before = graphOf(
      mapping(
        [
          "    const b = { id: 'A', name: 'N' };",
          '    const out = ctx.newDoc();',
          "    out.set('header', { orderNumber: 'X', buyer: b });",
          "    out.set('header', { buyer: { code: 'LATER' } });",
          '    return out;',
        ].join('\n'),
      ),
    );
    const after = ok(addWrite(before, { scope: [], to: BUYER_CODE, value: NEW, write: [2] }));
    expect(await header(after)).toEqual({
      orderNumber: 'X',
      buyer: { id: 'A', name: 'N', code: 'LATER' },
    });
    expect(printStep(after.body[3] as never)).toContain("code: 'NEW'");
    expect(printStep(after.body[4] as never)).toContain("code: 'LATER'");
  });

  it('WP-833 Q-1011 a dropped field never replaces an object or array literal that holds other fields; it is refused', () => {
    // A separate `set` of one value onto a composite fails at run time ("Field is not a simple
    // field"), and onto repeats would replace them, so even at top level the drop is refused.
    const cases: Array<[string, string]> = [
      ["{ id: 'A' }", 'buyer'],
      ["['A', 'B']", 'buyer'],
      ["{ id: 'A', code: ['1', '2'] }", 'buyer.code'],
      ["{ id: 'A', code: { x: '1' } }", 'buyer.code'],
    ];
    for (const [buyer, field] of cases) {
      for (const inLoop of [false, true]) {
        const refused = addWrite(headerWith(buyer, inLoop), {
          scope: inLoop ? [2] : [],
          to: { path: 'header', field },
          value: NEW,
        });
        expect(isEditFailure(refused) && refused.reason, `${buyer} ${inLoop}`).toMatch(
          /holds other fields\. Change that step in the code view/,
        );
      }
    }
  });

  it('WP-833 Q-1011 a field written twice in one object is not joined; a bad field address is refused', () => {
    // `orderNumber` is written twice; the later one wins at run time, so replacing the first would
    // change nothing.
    const twice = headerWith("'1', orderNumber: '2'");
    const top = ok(
      addWrite(twice, {
        scope: [],
        to: { path: 'header', field: 'orderNumber' },
        value: NEW,
        mode: 'replace',
      }),
    );
    expect(withoutSpans(top).body[2]).toEqual(withoutSpans(twice).body[2]);
    expect(printStep(top.body[3] as never)).toBe("out.set('header', {\n  orderNumber: 'NEW',\n});");
    const loop = addWrite(headerWith("'1', orderNumber: '2'", true), {
      scope: [2],
      to: { path: 'header', field: 'orderNumber' },
      value: NEW,
    });
    expect(isEditFailure(loop) && loop.reason).toMatch(/orderNumber twice/);
    for (const field of ['a.b.c', '.a', 'a.', 'a b', "a'"]) {
      expect(
        isEditFailure(
          addWrite(section10(), { scope: [], to: { path: 'header', field }, value: NEW }),
        ),
        field,
      ).toBe(true);
    }
  });

  it('WP-833 Q-1011 a write whose whole fields object is an expression is never doubled in a loop', () => {
    const loop = (fields: string) =>
      graphOf(
        mapping(
          `    const b = { id: 'A' };\n    const out = ctx.newDoc();\n    for (const sg of inn.all('SG25')) {\n      out.add('lines/line', ${fields});\n    }\n    return out;`,
        ),
      );
    for (const fields of ['{ ...b, item: 1 }', 'b']) {
      const g = loop(fields);
      const to = { path: 'lines/line', field: 'item' };
      const refused = addWrite(g, { scope: [2], to, value: NEW });
      expect(isEditFailure(refused) && refused.reason, fields).toMatch(/fields as an expression/);
    }
    // A write with no fields yet takes them as its own object.
    const bare = ok(
      addWrite(loop('{ item: 1 }'), { scope: [2], to: { path: 'lines', field: 'n' }, value: NEW }),
    );
    expect(bare.body[2]?.kind === 'loop' && bare.body[2].body).toHaveLength(2);
    const sg = graphOf(
      mapping("    const out = ctx.newDoc();\n    const sg = out.add('SG25');\n    return out;"),
    );
    const joined = ok(addWrite(sg, { scope: [], to: { path: 'SG25', field: 'x' }, value: NEW }));
    expect(printStep(joined.body[1] as never)).toBe(
      "const sg = out.add('SG25', {\n  x: 'NEW',\n});",
    );
  });

  it('WP-833 Q-1011 a flat composite key already in the object is replaced, not doubled', () => {
    const flat = headerWith("'ignored'");
    const g = graphOf(
      printMapping(flat).replace("buyer: 'ignored'", "'buyer.code': 'OLD', buyer: { id: 'A' }"),
    );
    const after = ok(
      addWrite(g, {
        scope: [],
        to: { path: 'header', field: 'buyer.code' },
        value: NEW,
        mode: 'replace',
      }),
    );
    const printed = printStep(after.body[2] as never);
    expect(printed).toContain("'buyer.code': 'NEW',");
    expect(printed).toContain("buyer: {\n    id: 'A',\n  },");
    expect(after.body).toHaveLength(4);
  });

  // Property: whatever the existing write passes, joining it either keeps every field the user
  // did not drop on, unchanged and in order, or leaves the write alone (a separate step or a
  // refusal).
  const leaf = fc.constantFrom(
    "'v'",
    'b',
    "ctx.state.get('ns', 'k')",
    "['1', '2']",
    '{ ...b }',
    'null',
  );
  const value = fc.oneof(
    leaf,
    fc.dictionary(fc.constantFrom('id', 'code', 'name'), leaf, { maxKeys: 3 }).map(
      (o) =>
        `{ ${Object.entries(o)
          .map(([k, v]) => `${k}: ${v}`)
          .join(', ')} }`,
    ),
  );
  const fieldsArb = fc.dictionary(fc.constantFrom('orderNumber', 'buyer', 'code'), value, {
    maxKeys: 3,
  });
  const target = fc.constantFrom(
    'orderNumber',
    'buyer',
    'code',
    'other',
    'buyer.code',
    'buyer.id',
    'code.id',
    'new.id',
  );
  /** Every leaf of an object literal by its address, one composite level deep. */
  const leaves = (e: Expr, prefix = ''): Map<string, Expr> => {
    const out = new Map<string, Expr>();
    if (e.kind !== 'object') return out;
    for (const f of e.fields) {
      const key = prefix ? `${prefix}.${f.key}` : f.key;
      if (!prefix && f.value.kind === 'object')
        for (const [k, v] of leaves(f.value, f.key)) out.set(k, v);
      else out.set(key, f.value);
    }
    return out;
  };
  /** Sometimes a write passes its whole fields object as an expression. */
  const whole = fc.constantFrom(null, null, null, 'b', '{ ...b, code: 1 }');
  /** A write in the scope: often of `header`, sometimes of another record. */
  const writeArb = fc.record({
    path: fc.constantFrom('header', 'header', 'other'),
    method: fc.constantFrom('set', 'add'),
    fields: fieldsArb,
    asExpr: whole,
  });
  type Write = {
    path: string;
    method: string;
    fields: Record<string, string>;
    asExpr: string | null;
  };
  const writeText = (w: Write) =>
    `out.${w.method}('${w.path}', ${
      w.asExpr ??
      `{ ${Object.entries(w.fields)
        .map(([k, v]) => `${k}: ${v}`)
        .join(', ')} }`
    });`;
  const argsOf = (s: Step) => (s as { expr: { args: Expr[] } }).expr.args;
  it('WP-833 Q-1011 property: a drop changes only the dropped field of the write it targets', async () => {
    // How often each kind of case came up, so the property cannot pass by never reaching one.
    const seen = { severalJoined: 0, keyboardRefused: 0, separateSet: 0, expressionTarget: 0 };
    await fc.assert(
      fc.property(
        fc.array(writeArb, { minLength: 1, maxLength: 4 }),
        fc.option(fc.nat(), { nil: undefined }),
        target,
        fc.boolean(),
        (writes, pick, field, inLoop) => {
          const lines = writes.map(writeText);
          const body = inLoop
            ? `    for (const sg of inn.all('SG25')) {\n${lines.map((l) => `      ${l}`).join('\n')}\n    }`
            : lines.map((l) => `    ${l}`).join('\n');
          const before = graphOf(
            mapping(
              `    const b = { id: 'A' };\n    const out = ctx.newDoc();\n${body}\n    return out;`,
            ),
          );
          const scope = inLoop ? [2] : [];
          const offset = inLoop ? 0 : 2;
          const headers = writes.flatMap((w, k) => (w.path === 'header' ? [k + offset] : []));
          // The canvas node's step (a header write), or none for the keyboard form.
          const chosen =
            pick === undefined || headers.length === 0
              ? undefined
              : (headers[pick % headers.length] as number);
          const write = chosen === undefined ? undefined : [...scope, chosen];
          const to = { path: 'header', field };
          // WP-922: replace is Q-1011's join, so the drop behaves as before the choice existed.
          const result = addWrite(before, {
            scope,
            to,
            value: NEW,
            mode: 'replace',
            ...(write ? { write } : {}),
          });
          if (write === undefined && headers.length > 1) {
            expect(isEditFailure(result)).toBe(true);
            seen.keyboardRefused += 1;
            return;
          }
          if (chosen !== undefined && writes[chosen - offset]?.asExpr) seen.expressionTarget += 1;
          if (isEditFailure(result)) return;
          const joined = chosen ?? headers[0];
          const was = withoutSpans({
            ...before,
            body: [...(stepsIn(before, scope) as Step[])],
          }).body;
          const is = withoutSpans({
            ...result,
            body: [...(stepsIn(result, scope) as Step[])],
          }).body;
          if (is.length > was.length) {
            // A new write at the end of the scope (the first write of the record), or a separate
            // set straight after the targeted document set in map's body (never in a loop).
            // Nothing else changes.
            if (joined !== undefined) {
              expect(inLoop).toBe(false);
              expect(writes[joined - offset]?.method).toBe('set');
            }
            const end = joined !== undefined ? joined + 1 : inLoop ? was.length : was.length - 1;
            expect([...is.slice(0, end), ...is.slice(end + 1)]).toEqual(was);
            if (joined !== undefined) seen.separateSet += 1;
            const added = argsOf(is[end] as Step);
            expect((is[end] as { expr: { method: string } }).expr.method).toBe(
              inLoop ? 'add' : 'set',
            );
            expect(added[0]).toEqual({ kind: 'lit', value: 'header' });
            expect([...leaves(added[1] as Expr)]).toEqual([[field, NEW]]);
            return;
          }
          // Joined in place: only the targeted write changed, and only its dropped field.
          expect(joined).toBeDefined();
          if (headers.length > 1) seen.severalJoined += 1;
          is.forEach((s, k) => {
            if (k !== joined) expect(s, `step ${k}`).toEqual(was[k]);
          });
          const old = argsOf(was[joined as number] as Step)[1] as Expr;
          const now = argsOf(is[joined as number] as Step)[1] as Expr;
          // A write passing its whole fields object as an expression is never changed.
          expect(old.kind).toBe('object');
          const oldLeaves = leaves(old);
          const newLeaves = leaves(now);
          expect(newLeaves.get(field)).toEqual(NEW);
          for (const [k, v] of oldLeaves) if (k !== field) expect(newLeaves.get(k), k).toEqual(v);
          expect([...newLeaves.keys()].filter((k) => !oldLeaves.has(k) && k !== field)).toEqual([]);
          const replaced = oldLeaves.get(field);
          expect(replaced?.kind === 'object' || replaced?.kind === 'array').toBe(false);
        },
      ),
      { numRuns: Math.max(runs, 300) },
    );
    for (const [kind, count] of Object.entries(seen)) expect(count, kind).toBeGreaterThan(0);
  });
});

describe('WP-833 Q-1011 a drop joins the write of the node it lands on, never another', () => {
  const NEW = { kind: 'lit' as const, value: 'NEW' };
  const DTM = (qualifier: string, field: string) =>
    `out.add('DTM', { C507: { '2005': '${qualifier}', '2380': inn.value('HDR', '${field}') } });`;
  /** `out` and the two DTM writes (order date, delivery date), in a loop when `inLoop`. */
  const twoDates = (inLoop = false) => {
    const writes = [DTM('137', 'orderDate'), DTM('2', 'deliveryDate')];
    const body = inLoop
      ? `    for (const sg of inn.all('SG25')) {\n${writes.map((w) => `      ${w}`).join('\n')}\n    }`
      : writes.map((w) => `    ${w}`).join('\n');
    return graphOf(mapping(`    const out = ctx.newDoc();\n${body}\n    return out;`));
  };
  const date = { path: 'DTM', field: 'C507.2380' };
  const steps = (g: MappingGraph, scope: StepPath) =>
    withoutSpans({ ...g, body: [...(stepsIn(g, scope) as Step[])] }).body;

  it('WP-833 Q-1011 two DTM writes: a drop on the order date changes that write and leaves the delivery date', async () => {
    const before = twoDates();
    for (const [write, other] of [
      [1, 2],
      [2, 1],
    ] as const) {
      const after = ok(
        addWrite(before, { scope: [], to: date, value: NEW, write: [write], mode: 'replace' }),
      );
      expect(printStep(after.body[write] as never)).toContain("'2380': 'NEW'");
      expect(steps(after, [])[other]).toEqual(steps(before, [])[other]);
      expect(after.body).toHaveLength(before.body.length);
    }
    // Run in the sandbox: the order date record gets the new date, the delivery date keeps its own.
    const after = ok(
      addWrite(before, { scope: [], to: date, value: NEW, write: [1], mode: 'replace' }),
    );
    const result = await behaviour(printMapping(after));
    const tree = JSON.parse(JSON.stringify((result as { outputs: unknown }).outputs));
    const dtms = tree[0].tree.c.filter((n: { rec: string }) => n.rec === 'DTM');
    expect(dtms.map((n: { f: { C507: Record<string, unknown> } }) => n.f.C507['2005'])).toEqual([
      '137',
      '2',
    ]);
    expect(dtms[0].f.C507['2380']).toBe('NEW');
    expect(dtms[1].f.C507['2380']).not.toBe('NEW');
  });

  it('WP-833 Q-1011 NAD+BY and NAD+SU, and two RFF writes in a loop: only the targeted write changes', () => {
    const nad = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    out.add('NAD', { '3035': 'BY', C082: { '3039': 'B1' } });\n    out.add('NAD', { '3035': 'SU', C082: { '3039': 'S1' } });\n    return out;",
      ),
    );
    const party = { path: 'NAD', field: 'C082.3055' };
    const by = ok(addWrite(nad, { scope: [], to: party, value: NEW, write: [1] }));
    expect(printStep(by.body[1] as never)).toContain("'3039': 'B1',\n    '3055': 'NEW',");
    expect(steps(by, [])[2]).toEqual(steps(nad, [])[2]);
    // Nested in a loop, written through a bound record: `const sg = out.add('SG1')`.
    const rff = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    for (const g of inn.all('SG25')) {\n      const sg = out.add('SG1');\n      sg.add('RFF', { C506: { '1153': 'ON' } });\n      sg.add('RFF', { C506: { '1153': 'VN' } });\n    }\n    return out;",
      ),
    );
    const ref1154 = { path: 'SG1/RFF', field: 'C506.1154' };
    for (const [write, other] of [
      [1, 2],
      [2, 1],
    ] as const) {
      const after = ok(addWrite(rff, { scope: [1], to: ref1154, value: NEW, write: [1, write] }));
      const now = steps(after, [1]);
      const was = steps(rff, [1]);
      expect(printStep(now[write] as never)).toContain("'1154': 'NEW'");
      expect(now[other]).toEqual(was[other]);
      expect(now[0]).toEqual(was[0]);
      expect(now).toHaveLength(was.length);
    }
  });

  it('WP-833 Q-1011 with no node (the keyboard form), two writes of the record in the scope are refused', () => {
    for (const [g, scope] of [
      [twoDates(), []],
      [twoDates(true), [1]],
    ] as const) {
      const refused = addWrite(g, { scope, to: date, value: NEW });
      expect(isEditFailure(refused) && refused.reason).toMatch(/2 steps write DTM/);
    }
    // One write is not ambiguous.
    const one = ok(removeStep(twoDates(), [2]));
    const joined = ok(addWrite(one, { scope: [], to: date, value: NEW, mode: 'replace' }));
    expect(printStep(joined.body[1] as never)).toContain("'2380': 'NEW'");
  });

  it('WP-833 Q-1011 the targeted step must be a write of that record in that scope', () => {
    const g = twoDates(true);
    const tries: Array<[StepPath, StepPath, RegExp]> = [
      [[], [1, 0], /not a write of DTM/],
      [[], [0], /not a write of DTM/],
      [[], [2], /not a write of DTM/],
      [[1], [1, 5], /not a write of DTM/],
      [[1], [0], /not a write of DTM/],
    ];
    for (const [scope, write, reason] of tries) {
      const refused = addWrite(g, { scope, to: date, value: NEW, write });
      expect(isEditFailure(refused) && refused.reason, write.join('.')).toMatch(reason);
    }
    const wrongPath = addWrite(g, {
      scope: [1],
      to: { path: 'NAD', field: '3035' },
      value: NEW,
      write: [1, 0],
    });
    expect(isEditFailure(wrongPath) && wrongPath.reason).toMatch(/not a write of NAD/);
  });

  it('WP-833 Q-1011 a separate set goes to the same document as the targeted write', () => {
    const g = graphOf(
      mapping(
        "    const b = { id: 'A' };\n    const out = ctx.newDoc();\n    out.set('header', { buyer: b });\n    const out2 = ctx.newDoc();\n    out2.set('header', { buyer: b });\n    return out;",
      ),
    );
    const to = { path: 'header', field: 'buyer.code' };
    for (const [write, doc] of [
      [2, 'out'],
      [4, 'out2'],
    ] as const) {
      const after = ok(addWrite(g, { scope: [], to, value: NEW, write: [write] }));
      expect(printStep(after.body[write + 1] as never)).toBe(
        `${doc}.set('header', {\n  buyer: {\n    code: 'NEW',\n  },\n});`,
      );
    }
    // With no write to join and two output documents, the keyboard form cannot tell which one.
    const none = addWrite(g, { scope: [], to: { path: 'trailer', field: 'n' }, value: NEW });
    expect(isEditFailure(none) && none.reason).toMatch(/more than one output document/);
  });

  it('WP-834 Q-1011 the separate set goes before a later step that removes the record, which stays removed', async () => {
    const g = graphOf(
      mapping(
        "    const b = { id: 'A' };\n    const out = ctx.newDoc();\n    out.set('header', { buyer: b });\n    out.remove('header');\n    return out;",
      ),
    );
    const after = ok(
      addWrite(g, {
        scope: [],
        to: { path: 'header', field: 'buyer.code' },
        value: NEW,
        write: [2],
      }),
    );
    expect(printStep(after.body[3] as never)).toContain("code: 'NEW'");
    expect(printStep(after.body[4] as never)).toBe("out.remove('header');");
    const result = await behaviour(printMapping(after));
    const tree = JSON.parse(JSON.stringify((result as { outputs: unknown }).outputs));
    expect(tree[0].tree.c.filter((n: { rec: string }) => n.rec === 'header')).toEqual([]);
  });
});

describe('WP-833 AC3 inside a loop scope a write reads relative to the loop item', () => {
  it('WP-833 AC3 REQ-WEB-015 Q-1011 SG25/LIN 1082 onto lines/line lineNumber joins the loop write; all 3 cases pass', async () => {
    const graph = section10();
    expect(listSteps(graph).find((s) => s.step.kind === 'loop')?.at).toEqual([4]);
    const value = read(graph, [4], 'SG25/LIN', '1082');
    const to = { path: 'lines/line', field: 'lineNumber' };
    const after = ok(addWrite(graph, { scope: [4], to, value, mode: 'replace' }));
    const loop = after.body[4];
    if (loop?.kind !== 'loop') throw new Error('no loop');
    expect(loop.body).toHaveLength(4);
    expect(printStep(loop.body[3] as never)).toBe(
      "out.add('lines').add('line', {\n  lineNumber: sg.one('LIN')?.get('1082'),\n" +
        "  item: lin.get('C212.7140'),\n  quantity: qty.get('C186.6060'),\n});",
    );
    expect(loop.span).toBeUndefined();
    expect(after.body[3]?.span).toEqual(graph.body[3]?.span);
    await compiles(after);
    roundTrips(after);
    await passesSection10Cases(after);
  });

  it('WP-833 AC3 a record the loop does not write yet gets one out.add per item', () => {
    const graph = section10();
    const value = read(graph, [4], 'SG25/LIN', '1082');
    const after = ok(
      addWrite(graph, { scope: [4], to: { path: 'notes/note', field: 'text' }, value }),
    );
    const loop = after.body[4];
    expect(loop?.kind === 'loop' && printStep(loop.body.at(-1) as never)).toBe(
      "out.add('notes/note', {\n  text: sg.one('LIN')?.get('1082'),\n});",
    );
  });

  it('WP-836 AC1 REQ-WEB-015 Q-1111 a new loop write with repeat adds the repeating group per item; all 3 cases pass', async () => {
    let graph = graphOf(
      mapping(
        [
          '    const out = ctx.newDoc();',
          "    const po = inn.require('BGM', '1004');",
          '    ctx.setBusinessRef(po);',
          "    out.set('header', {",
          '      orderNumber: po,',
          "      orderDate: ctx.fmt.date(inn.value('DTM[C507.2005=137]', 'C507.2380'), 'CCYYMMDD', 'ISO'),",
          '      buyer: { id: ctx.partners.from.code },',
          '    });',
          "    for (const sg of inn.all('SG25')) {",
          "      if (!sg.one('QTY[C186.6063=21]')) return ctx.fail('NO_ORDER_QTY', 'no ordered quantity');",
          '    }',
          '    return out;',
        ].join('\n'),
      ),
    );
    const add = (field: string, path: string, from: string) =>
      ok(
        addWrite(graph, {
          scope: [4],
          to: { path: 'lines/line', field },
          value: read(graph, [4], path, from),
          repeat: 'lines',
        }),
      );
    graph = add('lineNumber', 'SG25/LIN', '1082');
    graph = add('item', 'SG25/LIN', 'C212.7140');
    graph = add('quantity', 'SG25/QTY[C186.6063=21]', 'C186.6060');
    const loop = graph.body[4];
    if (loop?.kind !== 'loop') throw new Error('no loop');
    // One write per item after the guard, the later fields joined into it.
    expect(loop.body).toHaveLength(2);
    expect(printStep(loop.body[1] as never)).toBe(
      "out.add('lines').add('line', {\n  lineNumber: sg.one('LIN')?.get('1082'),\n" +
        "  item: sg.one('LIN')?.get('C212.7140'),\n" +
        "  quantity: sg.one('QTY[C186.6063=21]')?.get('C186.6060'),\n});",
    );
    await compiles(graph);
    roundTrips(graph);
    await passesSection10Cases(graph);
  });

  it('WP-836 Q-1111 repeat must be the output path or a group above it; equal to the path it changes nothing', () => {
    const graph = section10();
    const value = read(graph, [4], 'SG25/LIN', '1082');
    const to = { path: 'notes/note', field: 'text' };
    expect(addWrite(graph, { scope: [4], to, value, repeat: 'lines' })).toMatchObject({
      kind: 'failure',
    });
    expect(addWrite(graph, { scope: [4], to, value, repeat: 'notes/no' })).toMatchObject({
      kind: 'failure',
    });
    expect(ok(addWrite(graph, { scope: [4], to, value, repeat: 'notes/note' }))).toEqual(
      ok(addWrite(graph, { scope: [4], to, value })),
    );
  });

  it('WP-833 AC3 a field of the loop node itself reads item.get, and a path outside reads inn.value', () => {
    const graph = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    for (const lin of inn.all('SG25/LIN')) {\n    }\n    return out;",
      ),
    );
    expect(read(graph, [1], 'SG25/LIN', '1082')).toEqual({
      kind: 'call',
      target: { kind: 'ref', path: ['lin'] },
      method: 'get',
      optional: false,
      args: [{ kind: 'lit', value: '1082' }],
    });
    expect(read(graph, [1], 'BGM', '1004')).toMatchObject({
      method: 'value',
      target: { path: ['inn'] },
    });
    expect(isEditFailure(readField(graph, [0], { path: 'BGM', field: '1004' }))).toBe(true);
  });

  it('WP-833 AC3 nested loops read from the innermost loop that holds the path', () => {
    const csv = graphOf(loadSample('csv-orders-to-edifact').source);
    const inner = listSteps(csv).find((s) => s.step.kind === 'loop' && s.at.length === 2);
    if (!inner) throw new Error('no inner loop');
    expect(inner.at).toEqual([1, 10]);
    expect(read(csv, inner.at, 'ORDER/LIN', 'item')).toMatchObject({
      target: { path: ['lin'] },
      method: 'get',
    });
    expect(read(csv, inner.at, 'ORDER/HDR', 'orderNumber')).toMatchObject({
      method: 'get',
      optional: true,
      target: { method: 'one', target: { path: ['order'] }, args: [{ value: 'HDR' }] },
    });
  });
});

describe('WP-833 AC3 a loop-relative read keeps qualifier filters', () => {
  /** `for (const it of inn.all(over)) {}` and the read of `path · F` inside it, printed. */
  const readIn = (over: string, path: string): string => {
    const graph = graphOf(
      mapping(
        `    const out = ctx.newDoc();\n    for (const it of inn.all(${JSON.stringify(over)})) {\n    }\n    return out;`,
      ),
    );
    const value = read(graph, [1], path, 'F');
    return printStep({ kind: 'effect', expr: value });
  };

  it('WP-833 AC3 equal filters read from the loop item', () => {
    expect(readIn('SG2/NAD[3035=BY]', 'SG2/NAD[3035=BY]')).toBe("it.get('F');");
    expect(readIn('SG25[x=1]', 'SG25[x=1]/LIN[y=2]')).toBe("it.one('LIN[y=2]')?.get('F');");
  });

  it('WP-833 AC3 different filters read the filtered path from the input, not the loop item', () => {
    expect(readIn('SG2/NAD[3035=BY]', 'SG2/NAD[3035=SU]')).toBe(
      "inn.value('SG2/NAD[3035=SU]', 'F');",
    );
    expect(readIn('SG25[x=1]', 'SG25[x=2]/LIN')).toBe("inn.value('SG25[x=2]/LIN', 'F');");
  });

  it('WP-833 AC3 a filter only on the dropped field reads the filtered path from the input', () => {
    expect(readIn('SG2/NAD', 'SG2/NAD[3035=BY]')).toBe("inn.value('SG2/NAD[3035=BY]', 'F');");
  });

  it('WP-833 AC3 a filter only on the loop reads from the loop item', () => {
    expect(readIn('SG2/NAD[3035=BY]', 'SG2/NAD')).toBe("it.get('F');");
    expect(readIn('SG25[x=1]', 'SG25/LIN')).toBe("it.one('LIN')?.get('F');");
  });

  const step = fc.constantFrom('', '[3035=BY]', '[3035=SU]', "[a='x/y]']");
  it('WP-833 AC3 property: a read is loop-relative only when every shared step keeps its filter', async () => {
    await fc.assert(
      fc.property(step, step, step, step, (loop1, loop2, own1, own2) => {
        const over = `SG2${loop1}/NAD${loop2}`;
        const printed = readIn(over, `SG2${own1}/NAD${own2}/CTA`);
        const keeps = (l: string, o: string) => o === '' || o === l;
        if (keeps(loop1, own1) && keeps(loop2, own2)) {
          expect(printed).toBe("it.one('CTA')?.get('F');");
        } else {
          expect(printed).toContain(`inn.value(`);
          expect(printed).toContain(`NAD${own2.replace(/'/g, "\\'")}/CTA`);
        }
      }),
      { numRuns: Math.min(runs, 200) },
    );
  });
});

describe('WP-833 AC4 moving a step changes the printed order, never past a dependency', () => {
  it('WP-833 AC4 REQ-WEB-015 moving setBusinessRef below the header write changes the printed order', async () => {
    const graph = section10();
    const after = ok(moveStep(graph, [2], 3));
    const lines = printedLines(after);
    const ref = lines.findIndex((l) => l.includes('ctx.setBusinessRef(po)'));
    const header = lines.findIndex((l) => l.includes("out.set('header'"));
    expect(header).toBeLessThan(ref);
    expect(after.body[3]?.span).toEqual(graph.body[2]?.span);
    await compiles(after);
    roundTrips(after);
  });

  it('WP-833 AC4 a variable never moves below its use, and a use never above its variable', () => {
    const graph = section10();
    // po (step 2) is used by setBusinessRef (step 3).
    expect(canMoveStep(graph, [1], 2)).toBe(false);
    expect(canMoveStep(graph, [2], 1)).toBe(false);
    expect(canMoveStep(graph, [2], 0)).toBe(false);
    const refused = moveStep(graph, [1], 2);
    expect(isEditFailure(refused) && refused.reason).toMatch(/po/);
    // out is used by every write.
    expect(canMoveStep(graph, [0], 1)).toBe(true);
    expect(canMoveStep(graph, [0], 3)).toBe(false);
    // Inside the loop: qty is used by the guard.
    expect(canMoveStep(graph, [4, 1], 2)).toBe(false);
    expect(canMoveStep(graph, [4, 0], 1)).toBe(true);
  });

  it('WP-833 AC4 nothing moves past a return, and a return never moves', () => {
    const graph = section10();
    expect(canMoveStep(graph, [4], 5)).toBe(false);
    expect(canMoveStep(graph, [5], 4)).toBe(false);
    expect(canMoveStep(graph, [4], 4)).toBe(false);
    expect(canMoveStep(graph, [4], -1)).toBe(false);
    expect(canMoveStep(graph, [7], 1)).toBe(false);
  });

  it('WP-833 AC4 a code step counts as using every name it mentions', () => {
    const graph = graphOf(
      mapping('    let n = 1;\n    n += 2;\n    const out = ctx.newDoc();\n    return out;'),
    );
    expect(canMoveStep(graph, [1], 0)).toBe(false);
    // WP-834 review round 4: a code step never moves at all, and code that assigns a name a
    // step binds turns every move off.
    expect(canMoveStep(graph, [1], 2)).toBe(false);
    expect(canMoveStep(graph, [2], 0)).toBe(false);
  });
});

describe('WP-833 deliverable 1 variables, loops and removal', () => {
  it('WP-833 add variable binds a read in the scope; names must be new identifiers', async () => {
    const graph = section10();
    const after = ok(
      addVariable(graph, {
        scope: [4],
        name: 'item',
        from: { path: 'SG25/LIN', field: 'C212.7140' },
      }),
    );
    const loop = after.body[4];
    expect(loop?.kind === 'loop' && printStep(loop.body.at(-1) as never)).toBe(
      "const item = sg.one('LIN')?.get('C212.7140');",
    );
    await compiles(after);
    for (const name of ['po', 'sg', 'inn', 'ctx', 'for', '1x', 'a-b', '', 'defineMapping']) {
      expect(
        isEditFailure(addVariable(graph, { scope: [], name, from: { path: 'BGM' } })),
        name,
      ).toBe(true);
    }
    const node = ok(addVariable(graph, { scope: [], name: 'bgm', from: { path: 'BGM' } }));
    expect(printStep(node.body.at(-2) as never)).toBe("const bgm = inn.one('BGM');");
  });

  it('WP-833 add loop loops over a path, relative to an enclosing loop', async () => {
    const graph = section10();
    const top = ok(addLoop(graph, { scope: [], item: 'nad', path: 'SG2/NAD' }));
    expect(printStep(top.body.at(-2) as never)).toBe("for (const nad of inn.all('SG2/NAD')) {\n}");
    const inner = ok(addLoop(graph, { scope: [4], item: 'ftx', path: 'SG25/FTX' }));
    const loop = inner.body[4];
    expect(loop?.kind === 'loop' && printStep(loop.body.at(-1) as never)).toBe(
      "for (const ftx of sg.all('FTX')) {\n}",
    );
    expect(isEditFailure(addLoop(graph, { scope: [4], item: 'again', path: 'SG25' }))).toBe(true);
    await compiles(top);
    roundTrips(inner);
  });

  it('WP-833 remove step drops a step nothing depends on and refuses one something uses', async () => {
    const graph = section10();
    const after = ok(removeStep(graph, [2]));
    expect(printMapping(after)).not.toContain('setBusinessRef');
    expect(listSteps(after)).toHaveLength(listSteps(graph).length - 1);
    await compiles(after);
    expect(canRemoveStep(graph, [1])).toBe(false);
    expect(canRemoveStep(graph, [0])).toBe(false);
    const refused = removeStep(graph, [1]);
    expect(isEditFailure(refused) && refused.reason).toMatch(/po/);
    expect(canRemoveStep(graph, [4])).toBe(true);
    expect(canRemoveStep(graph, [4, 0])).toBe(false);
    // The mapping's final `return out;` is not offered for removal (it would return nothing).
    expect(canRemoveStep(graph, [5])).toBe(false);
    expect(isEditFailure(removeStep(graph, []))).toBe(true);
    expect(isEditFailure(removeStep(graph, [42]))).toBe(true);
  });

  it('WP-833 listSteps numbers steps in order, loop bodies included', () => {
    const steps = listSteps(section10());
    expect(steps.map((s) => s.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(steps.map((s) => s.at)).toEqual([
      [0],
      [1],
      [2],
      [3],
      [4],
      [4, 0],
      [4, 1],
      [4, 2],
      [4, 3],
      [5],
    ]);
  });
});

// AC5, section 17 Property: every edit operation, applied to the WP-207 samples in random
// sequences with random arguments, gives a graph whose printed script compiles and parses back to
// the same graph. SPUR_PROPERTY_RUNS sets the case count (default 60 per operation).

const runs = (() => {
  const n = Number.parseInt(process.env.SPUR_PROPERTY_RUNS ?? '', 10);
  return Number.isSafeInteger(n) && n > 0 ? Math.min(n, 1_000) : 60;
})();

const INPUT_FIELDS = [
  { path: 'BGM', field: '1004' },
  { path: 'DTM[C507.2005=137]', field: 'C507.2380' },
  { path: 'SG25/LIN', field: '1082' },
  { path: 'SG25/QTY[C186.6063=21]', field: 'C186.6060' },
  { path: 'SG2/NAD[3035=BY]', field: 'C082.3039' },
  { path: 'ORDER/HDR', field: 'orderNumber' },
  { path: 'ORDER/LIN', field: 'item' },
  { path: "ST/N1[98='a/b]']", field: '93' },
];
const OUTPUT_FIELDS = [
  { path: 'header', field: 'orderNumber' },
  { path: 'header', field: 'buyer.id' },
  { path: 'lines/line', field: 'item' },
  { path: 'BGM', field: '1004' },
  { path: 'SG25/LIN', field: 'C212.7140' },
];
const LOOP_PATHS = ['SG25', 'SG25/LIN', 'ORDER/LIN', 'SG2/NAD', 'ST/N1'];
const NAMES = ['v', 'total', 'x_2', '$n', 'po', 'sg', 'for', 'out'];

type Op = (graph: MappingGraph) => EditResult;
const scopes = (g: MappingGraph): StepPath[] => [
  [],
  ...listSteps(g)
    .filter((s) => s.step.kind === 'loop')
    .map((s) => s.at),
];
const pick = <T>(items: readonly T[], n: number): T => items[n % items.length] as T;

const writeOp = fc.tuple(fc.nat(), fc.nat(), fc.nat(), fc.boolean()).map(
  ([s, f, t, lit]): Op =>
    (g) => {
      const scope = pick(scopes(g), s);
      const value = lit
        ? { kind: 'lit' as const, value: `v${f}` }
        : readField(g, scope, pick(INPUT_FIELDS, f));
      if ('reason' in value) return value;
      return addWrite(g, { scope, to: pick(OUTPUT_FIELDS, t), value });
    },
);
const variableOp = fc.tuple(fc.nat(), fc.nat(), fc.nat(), fc.boolean()).map(
  ([s, n, f, field]): Op =>
    (g) => {
      const from = pick(INPUT_FIELDS, f);
      return addVariable(g, {
        scope: pick(scopes(g), s),
        name: pick(NAMES, n),
        from: field ? from : { path: from.path },
      });
    },
);
const loopOp = fc.tuple(fc.nat(), fc.nat(), fc.nat()).map(
  ([s, n, p]): Op =>
    (g) =>
      addLoop(g, { scope: pick(scopes(g), s), item: pick(NAMES, n), path: pick(LOOP_PATHS, p) }),
);
const removeOp = fc.nat().map(
  (n): Op =>
    (g) =>
      removeStep(g, pick(listSteps(g), n).at),
);
// The first allowed move from a random step and place, so the move property applies a move in
// every case (review round 4: the floor used to depend on random picks); the samples whose
// moves are all off are checked on their own below.
const moveOp = fc.tuple(fc.nat(), fc.nat()).map(
  ([n, to]): Op =>
    (g) => {
      const steps = listSteps(g);
      for (let k = 0; k < steps.length; k++) {
        const { at } = pick(steps, n + k);
        const length = stepsIn(g, at.slice(0, -1))?.length ?? 1;
        for (let t = 0; t < length; t++) {
          if (canMoveStep(g, at, (to + t) % length)) return moveStep(g, at, (to + t) % length);
        }
      }
      return moveStep(g, pick(steps, n).at, to % (stepsIn(g, [])?.length ?? 1));
    },
);

const sample = fc.constantFrom(...SAMPLES).map((name) => graphOf(loadSample(name).source));
/** The samples made only of canvas steps, which allow moves (WP-834). */
const MOVABLE = SAMPLES.filter((name) => movesOff(graphOf(loadSample(name).source)) === null);
const movable = fc.constantFrom(...MOVABLE).map((name) => graphOf(loadSample(name).source));

/** Edits applied and refused in the current property, so a test proves it exercised both. */
const tally = { applied: 0, refused: 0 };

async function editsKeepTheScriptValid(base: MappingGraph, ops: Op[]): Promise<void> {
  let graph = base;
  for (const op of ops) {
    const before = JSON.stringify(graph);
    const result = op(graph);
    expect(JSON.stringify(graph), 'an edit never changes its input').toBe(before);
    if (isEditFailure(result)) {
      expect(result.reason.length).toBeGreaterThan(0);
      tally.refused += 1;
      continue;
    }
    tally.applied += 1;
    graph = result;
    expect(scopeErrors(graph, base), printMapping(graph)).toEqual([]);
    roundTrips(graph);
    await compiles(graph);
  }
}

describe('WP-833 AC5 every edit operation is property-tested', () => {
  const cases: Array<[string, fc.Arbitrary<Op>]> = [
    ['add write', writeOp],
    ['add variable', variableOp],
    ['add loop', loopOp],
    ['remove step', removeOp],
    ['move step', moveOp],
  ];
  for (const [name, op] of cases) {
    it(`WP-833 AC5 REQ-WEB-015 ${name}: the printed script compiles and parse(print(g)) equals g (${runs} cases)`, async () => {
      Object.assign(tally, { applied: 0, refused: 0 });
      await fc.assert(
        fc.asyncProperty(
          name === 'move step' ? movable : sample,
          fc.array(op, { minLength: 1, maxLength: 3 }),
          editsKeepTheScriptValid,
        ),
        { numRuns: runs },
      );
      // WP-834: the move op picks an allowed move, so every case applies at least one.
      if (name === 'move step') expect(tally.applied).toBeGreaterThanOrEqual(runs);
      else expect(tally.applied).toBeGreaterThan(runs / 4);
    }, 120_000);
  }

  it('WP-834 move step: the samples with code or calls the canvas cannot follow refuse every move', () => {
    expect(MOVABLE).toEqual(['edifact-orders-to-json', 'orders-skip-and-fail']);
    for (const name of SAMPLES.filter((n) => !MOVABLE.includes(n))) {
      const g = graphOf(loadSample(name).source);
      for (const { at } of listSteps(g)) {
        const length = stepsIn(g, at.slice(0, -1))?.length ?? 1;
        for (let to = 0; to < length; to++) {
          const result = moveStep(g, at, to);
          expect(isEditFailure(result), `${name} ${at.join('.')} to ${to}`).toBe(true);
        }
      }
    }
  });

  it('WP-833 AC5 the scope check sees a use before its declaration and a removed declaration', () => {
    for (const name of SAMPLES)
      expect(scopeErrors(graphOf(loadSample(name).source)), name).toEqual([]);
    const graph = section10();
    const swapped = {
      ...graph,
      body: [graph.body[0], graph.body[2], graph.body[1], ...graph.body.slice(3)],
    };
    expect(scopeErrors(swapped as MappingGraph)).toEqual(['po in ctx.setBusinessRef(po);']);
    const removed = { ...graph, body: graph.body.slice(1) };
    expect(scopeErrors(removed, graph)).toContain("out in out.set('header', {");
  });

  it(`WP-833 AC5 mixed sequences of all five operations keep the script valid (${runs} cases)`, async () => {
    await fc.assert(
      fc.asyncProperty(
        sample,
        fc.array(fc.oneof(writeOp, variableOp, loopOp, removeOp, moveOp), {
          minLength: 2,
          maxLength: 6,
        }),
        editsKeepTheScriptValid,
      ),
      { numRuns: runs },
    );
  }, 120_000);
});

// WP-922 (REQ-WEB-024, Q-1171 decided 2026-12-31): a drop on a field the write already sets asks
// replace or combine; addWrite refuses it without a mode, so no caller replaces it silently.
describe('WP-922 a drop on a mapped field: writeState, replace and combine', () => {
  const orderNumber = { path: 'header', field: 'orderNumber' };
  const bgm = (g: MappingGraph) => read(g, [], 'BGM', '1004');
  const mapped = (g: MappingGraph, edit: Parameters<typeof writeState>[1]) => {
    const state = writeState(g, edit);
    if (isEditFailure(state as EditResult) || !('mapped' in state) || !state.mapped) {
      throw new Error(`not mapped: ${JSON.stringify(state)}`);
    }
    return state;
  };

  it('WP-922 deliverable 1 REQ-WEB-024 writeState says whether the field is mapped in that write, with its value', () => {
    const g = section10();
    const state = mapped(g, { scope: [], to: orderNumber });
    expect(state.current).toEqual({ kind: 'ref', path: ['po'] });
    expect(state.write).toEqual([3]);
    expect(state.number).toBe(4);
    expect(state.removes).toEqual([]);
    expect(state.removesLabel).toBeNull();
    expect(mapped(g, { scope: [], to: orderNumber, write: [3] }).write).toEqual([3]);
    expect(mapped(g, { scope: [], to: { path: 'header', field: 'buyer.id' } }).current).toEqual({
      kind: 'ref',
      path: ['ctx', 'partners', 'from', 'code'],
    });
    const loop = mapped(g, { scope: [4], to: { path: 'lines/line', field: 'item' } });
    expect(loop.write).toEqual([4, 3]);
    expect(loop.number).toBe(9);
    // A field the write does not set, a record no step writes: not mapped.
    expect(writeState(g, { scope: [], to: { path: 'header', field: 'note' } })).toEqual({
      mapped: false,
    });
    expect(writeState(g, { scope: [], to: { path: 'footer', field: 'x' } })).toEqual({
      mapped: false,
    });
    // The refusals of locating the write stay refusals.
    for (const edit of [
      { scope: [9], to: orderNumber },
      { scope: [], to: { path: 'header', field: '__proto__' } },
      { scope: [], to: orderNumber, write: [4] },
    ]) {
      expect(isEditFailure(writeState(g, edit) as EditResult), JSON.stringify(edit)).toBe(true);
    }
    // SPEC-Q-1196 a field passed inside an expression has no value the canvas can show.
    const expr = graphOf(
      mapping(
        "    const b = { id: 'A' };\n    const out = ctx.newDoc();\n    out.set('header', { buyer: b });\n    return out;",
      ),
    );
    expect(writeState(expr, { scope: [], to: { path: 'header', field: 'buyer.id' } })).toEqual({
      mapped: false,
    });
    expect(before(g)).toEqual(withoutSpans(section10()));
  });
  const before = (g: MappingGraph) => withoutSpans(g);

  it('WP-922 AC3 REQ-WEB-024 addWrite without a mode refuses a mapped field with the reason, and changes nothing', () => {
    const g = section10();
    const refused = addWrite(g, { scope: [], to: orderNumber, value: bgm(g) });
    expect(isEditFailure(refused) && refused.reason).toBe(
      'header · orderNumber is already mapped in step 4: choose replace or combine',
    );
    const dropped = addWrite(g, { scope: [], to: orderNumber, value: bgm(g), write: [3] });
    expect(isEditFailure(dropped)).toBe(true);
    expect(g).toEqual(section10());
    // A field no step sets yet needs no mode (AC6).
    ok(addWrite(g, { scope: [], to: { path: 'header', field: 'note' }, value: bgm(g) }));
  });

  it('WP-922 deliverable 3 REQ-WEB-024 every other refusal comes before the choice', () => {
    const g = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    out.set('header', { buyer: { id: 'A' }, orderNumber: 'X' });\n    for (const sg of inn.all('SG25')) {\n      const lin = sg.one('LIN');\n    }\n    return out;",
      ),
    );
    const own = addWrite(g, { scope: [], to: { path: 'header', field: 'buyer' }, value: lit('N') });
    expect(isEditFailure(own) && own.reason).toMatch(/holds other fields/);
    const hidden = addWrite(g, {
      scope: [],
      to: orderNumber,
      value: { kind: 'ref', path: ['lin'] },
    });
    expect(isEditFailure(hidden) && hidden.reason).toMatch(/"lin" is not visible/);
  });
  const lit = (value: string): Expr => ({ kind: 'lit', value });

  it('WP-922 AC2 REQ-WEB-024 replace prints the line the Q-1011 join printed', async () => {
    const g = section10();
    const after = ok(addWrite(g, { scope: [], to: orderNumber, value: bgm(g), mode: 'replace' }));
    expect(printStep(after.body[3] as never)).toContain(
      "  orderNumber: inn.value('BGM', '1004'),\n  orderDate:",
    );
    await compiles(after);
    await passesSection10Cases(after);
  });

  it('WP-922 AC2 REQ-WEB-024 Q-1171 combine "first that is present" prints current ?? new', async () => {
    const g = section10();
    for (const combine of [undefined, { form: 'first' as const }]) {
      const after = ok(
        addWrite(g, {
          scope: [],
          to: orderNumber,
          value: bgm(g),
          mode: 'combine',
          ...(combine ? { combine } : {}),
        }),
      );
      expect(printStep(after.body[3] as never)).toContain(
        "  orderNumber: po ?? inn.value('BGM', '1004'),\n  orderDate:",
      );
      expect(listSteps(after)).toHaveLength(listSteps(g).length);
      expect(movesOff(after)).toBe(movesOff(g));
      roundTrips(after);
      await compiles(after);
      await passesSection10Cases(after);
    }
  });

  it('WP-922 AC2 REQ-WEB-024 Q-1171 combine "join as text" prints a template with the typed separator', async () => {
    const g = section10();
    const joined = (separator?: string) =>
      printStep(
        ok(
          addWrite(g, {
            scope: [],
            to: orderNumber,
            value: bgm(g),
            mode: 'combine',
            combine: separator === undefined ? { form: 'join' } : { form: 'join', separator },
          }),
        ).body[3] as never,
      ).split('\n')[1];
    // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
    expect(joined()).toBe("  orderNumber: `${po ?? ''} ${inn.value('BGM', '1004') ?? ''}`,");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
    expect(joined('')).toBe("  orderNumber: `${po ?? ''}${inn.value('BGM', '1004') ?? ''}`,");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
    expect(joined(' / ')).toBe("  orderNumber: `${po ?? ''} / ${inn.value('BGM', '1004') ?? ''}`,");
    // Typed text is template text, never code.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
    expect(joined('`${x}\\\n')).toBe(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
      "  orderNumber: `${po ?? ''}\\`\\${x}\\\\\\n${inn.value('BGM', '1004') ?? ''}`,",
    );
    // A value that already falls back to '' is not wrapped twice.
    const empty = ok(
      addWrite(g, {
        scope: [],
        to: { path: 'header', field: 'buyer.id' },
        value: { kind: 'binary', op: '??', left: bgm(g), right: lit('') },
        mode: 'combine',
        combine: { form: 'join', separator: '-' },
      }),
    );
    expect(printStep(empty.body[3] as never)).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: printed mapping text
      "id: `${ctx.partners.from.code ?? ''}-${inn.value('BGM', '1004') ?? ''}`,",
    );
    const after = ok(
      addWrite(g, {
        scope: [4],
        to: { path: 'lines/line', field: 'item' },
        value: read(g, [4], 'SG25/LIN', '1082'),
        mode: 'combine',
        combine: { form: 'join', separator: ':' },
      }),
    );
    roundTrips(after);
    await compiles(after);
    const result = await behaviour(printMapping(after));
    expect(JSON.stringify(result)).toContain(':');
  });

  it('WP-922 AC4 REQ-WEB-024 writeState names an order-bound call replace would remove; other calls keep their order', () => {
    const g = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    ctx.counters.next('a');\n    out.set('header', { ref: ctx.counters.next('k'), seen: ctx.state.get('ns', 'x') });\n    ctx.counters.next('b');\n    return out;",
      ),
    );
    const ref = mapped(g, { scope: [], to: { path: 'header', field: 'ref' } });
    expect(ref.removes).toEqual([{ kind: 'counter', key: 'k', write: true }]);
    expect(ref.removesLabel).toBe('counter k');
    const seen = mapped(g, { scope: [], to: { path: 'header', field: 'seen' } });
    expect(seen.removes.map((u) => u.kind)).toEqual(['state']);
    expect(seen.removesLabel).toBe('state ns x');
    const uses = (graph: MappingGraph) =>
      listSteps(graph).flatMap(({ step }) => orderUses(step, 'ctx'));
    const replaced = ok(
      addWrite(g, {
        scope: [],
        to: { path: 'header', field: 'ref' },
        value: lit('R'),
        mode: 'replace',
      }),
    );
    expect(uses(replaced)).toEqual(uses(g).filter((u) => u.key !== 'k'));
    // Combine keeps the current value, so it keeps the call where it was.
    const combined = ok(
      addWrite(g, {
        scope: [],
        to: { path: 'header', field: 'ref' },
        value: lit('R'),
        mode: 'combine',
      }),
    );
    expect(uses(combined)).toEqual(uses(g));
  });

  it('WP-922 AC6 REQ-WEB-024 a mode on a field no step sets changes nothing about the drop', () => {
    const g = ok(removeStep(section10(), [3]));
    const plain = ok(addWrite(g, { scope: [], to: orderNumber, value: bgm(g) }));
    for (const mode of ['replace', 'combine'] as const) {
      expect(
        withoutSpans(ok(addWrite(g, { scope: [], to: orderNumber, value: bgm(g), mode }))),
      ).toEqual(withoutSpans(plain));
    }
  });

  it('WP-922 REQ-WEB-024 a field written twice combines with the value that wins (the last)', () => {
    const g = graphOf(
      mapping(
        "    const out = ctx.newDoc();\n    out.set('header', { orderNumber: '1', orderNumber: '2' });\n    return out;",
      ),
    );
    expect(mapped(g, { scope: [], to: orderNumber }).current).toEqual(lit('2'));
    const after = ok(addWrite(g, { scope: [], to: orderNumber, value: lit('N'), mode: 'combine' }));
    expect(printStep(after.body[2] as never)).toBe(
      "out.set('header', {\n  orderNumber: '2' ?? 'N',\n});",
    );
  });
});
