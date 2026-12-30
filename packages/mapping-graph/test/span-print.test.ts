import { afterAll, describe, expect, it } from 'vitest';
import { withBody } from '../src/edit.ts';
import {
  addLoop,
  addVariable,
  addWrite,
  type EditResult,
  type Expr,
  isEditFailure,
  type MappingGraph,
  moveStep,
  printMapping,
  removeStep,
  type Step,
} from '../src/index.ts';
import {
  behaviour,
  closeSandbox,
  graphOf,
  loadSample,
  mapping,
  SAMPLES,
  withoutSpans,
} from './helpers.ts';

// WP-831: the span-preserving printer. Given the source a graph was parsed from, unchanged steps
// are copied from it with their comments and formatting, and only changed and new steps are
// printed in the printer's style (spike findings 3 and 4).

afterAll(closeSandbox);

function ok(result: EditResult): MappingGraph {
  if (isEditFailure(result)) throw new Error(`edit refused: ${result.reason}`);
  return result;
}

/** Prints an edited graph against its source; the result parses back to the edited graph. */
function reprint(edited: MappingGraph, original: string): string {
  const printed = printMapping(edited, { original });
  expect(withoutSpans(graphOf(printed))).toEqual(withoutSpans(edited));
  return printed;
}

/** The lines of `after` that are not in `before`, and the lines of `before` not in `after`. */
function lineDiff(before: string, after: string): { added: string[]; removed: string[] } {
  const a = before.split('\n');
  const b = after.split('\n');
  // Longest common subsequence of lines, then what is left on each side.
  const width = b.length + 1;
  const dp = new Array<number>((a.length + 1) * width).fill(0);
  const lcs = (i: number, j: number): number => dp[i * width + j] as number;
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      dp[i * width + j] =
        a[i] === b[j] ? lcs(i + 1, j + 1) + 1 : Math.max(lcs(i + 1, j), lcs(i, j + 1));
    }
  }
  const added: string[] = [];
  const removed: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      i += 1;
      j += 1;
    } else if (j < b.length && (i === a.length || lcs(i, j + 1) >= lcs(i + 1, j))) {
      added.push(b[j++] as string);
    } else removed.push(a[i++] as string);
  }
  return { added, removed };
}

const lit = (value: string): Expr => ({ kind: 'lit', value });
const ref = (name: string): Expr => ({ kind: 'ref', path: [name] });

describe('WP-831 AC1 an unedited script prints byte for byte', () => {
  for (const name of SAMPLES) {
    it(`WP-831 AC1 REQ-WEB-015 ${name}: parse then print with the original gives the input bytes`, () => {
      const { source } = loadSample(name);
      expect(printMapping(graphOf(source), { original: source })).toBe(source);
    });
  }

  it('WP-831 AC1 REQ-WEB-015 comments, blank lines, odd spacing, quotes and number spellings are kept', () => {
    const source = `import { defineMapping } from "@spur/mapping-sdk"
/* a header */
export default defineMapping({
  from: { editype: "edifact", messageType: "ORDERS_D96A" },   // from
  to:   { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) { // the body
    const out = ctx.newDoc()


    let n = 0x10      // hex
\tconst po = inn.value( "BGM",/* inner */ '1004' ) ;
    for (const sg of inn.all("SG25")) {   /* loop */
      n += 1_000 ; const x = n; ctx.log.info(\`n \${x}\`)
      // end of the loop body
    }
    if (!po) { return ctx.skip("no po") }
    out.set('header', { orderNumber: po, orderDate: String(n) })
    return out
    /* end of
       map */
  } ,
}) ;
// after
`;
    expect(printMapping(graphOf(source), { original: source })).toBe(source);
  });

  it('WP-831 AC1 Windows line endings and tab indentation are kept', () => {
    const source = mapping(
      '\t\tconst out = ctx.newDoc();\r\n\t\t// note\r\n\t\treturn out;',
    ).replace(/\n/g, '\r\n');
    expect(printMapping(graphOf(source), { original: source })).toBe(source);
  });

  it('WP-831 AC1 without the original, or with another text, the graph prints in the library style', () => {
    const { source } = loadSample('x12-demo-to-xml');
    const graph = graphOf(source);
    const library = printMapping(graph);
    expect(library).not.toBe(source);
    expect(printMapping(graph, { original: `${source} ` })).toBe(library);
    expect(printMapping(graph, { original: source.replace('acme', 'acmf') })).toBe(library);
    expect(printMapping({ ...graph, layout: undefined } as never, { original: source })).toBe(
      library,
    );
  });
});

describe('WP-831 AC2 an edit changes only the edited step', () => {
  const SECTION_10 = loadSample('edifact-orders-to-json').source;
  const section10 = () => graphOf(SECTION_10);

  it('WP-831 AC2 REQ-WEB-015 removing a step removes only its lines', () => {
    const printed = reprint(ok(removeStep(section10(), [2])), SECTION_10);
    expect(lineDiff(SECTION_10, printed)).toEqual({
      added: [],
      removed: ['    ctx.setBusinessRef(po);'],
    });
  });

  it('WP-831 AC2 REQ-WEB-015 joining a field into a write changes only that write', () => {
    const graph = section10();
    const edited = ok(
      addWrite(graph, { scope: [], to: { path: 'header', field: 'note' }, value: lit('x') }),
    );
    const { added, removed } = lineDiff(SECTION_10, reprint(edited, SECTION_10));
    const write = graph.body[3]?.span as { start: number; end: number };
    const writeLines = SECTION_10.slice(write.start, write.end).split('\n');
    expect(removed.every((l) => writeLines.some((w) => l.endsWith(w)))).toBe(true);
    expect(added).toContain("      note: 'x',");
    expect(added.every((l) => !l.includes('setBusinessRef') && !l.includes('for ('))).toBe(true);
  });

  it('WP-831 AC2 REQ-WEB-015 a write added in a loop adds only its lines; the loop head is kept', () => {
    const graph = section10();
    const edited = ok(
      addWrite(graph, { scope: [4], to: { path: 'notes/note', field: 'text' }, value: ref('po') }),
    );
    expect(edited.body[4]?.span).toBeUndefined();
    const { added, removed } = lineDiff(SECTION_10, reprint(edited, SECTION_10));
    expect(removed).toEqual([]);
    expect(added).toEqual(["      out.add('notes/note', {", '        text: po,', '      });']);
  });

  it('WP-831 AC2 REQ-WEB-015 a variable and a loop added at the top level add only their lines', () => {
    const withVar = ok(
      addVariable(section10(), { scope: [], name: 'bgm', from: { path: 'BGM', field: '1225' } }),
    );
    expect(lineDiff(SECTION_10, reprint(withVar, SECTION_10))).toEqual({
      added: ["    const bgm = inn.value('BGM', '1225');"],
      removed: [],
    });
    const withLoop = ok(addLoop(section10(), { scope: [], item: 'nad', path: 'SG2/NAD' }));
    expect(lineDiff(SECTION_10, reprint(withLoop, SECTION_10))).toEqual({
      added: ["    for (const nad of inn.all('SG2/NAD')) {", '    }'],
      removed: [],
    });
  });

  it('WP-831 AC2 REQ-WEB-015 moving a step moves only its lines, its note with it', () => {
    const source = mapping(`    const out = ctx.newDoc();
    // the business reference first
    ctx.setBusinessRef('r'); // trailing
    ctx.log.info('hello');
    return out;`);
    const printed = reprint(ok(moveStep(graphOf(source), [1], 2)), source);
    expect(printed).toBe(
      source.replace(
        "    // the business reference first\n    ctx.setBusinessRef('r'); // trailing\n    ctx.log.info('hello');",
        "    ctx.log.info('hello');\n    // the business reference first\n    ctx.setBusinessRef('r'); // trailing",
      ),
    );
  });

  it('WP-831 AC2 a step moved out of a shared line gets a line of its own', () => {
    // WP-834: two log lines no longer swap (that changes the run log), so this moves two reads.
    const source = mapping(`    const out = ctx.newDoc();
    const a = inn.value('BGM', '1004'); const b = inn.value('BGM', '1225'); // after b
    return out;`);
    const printed = reprint(ok(moveStep(graphOf(source), [2], 1)), source);
    expect(printed).toContain(
      "    const out = ctx.newDoc();\n    const b = inn.value('BGM', '1225'); // after b\n    const a = inn.value('BGM', '1004');\n    return out;",
    );
  });

  it('WP-831 AC2 steps added to an empty loop go on their own lines', () => {
    const source = mapping(`    const out = ctx.newDoc();
    for (const sg of inn.all('SG25')) {}
    return out;`);
    const edited = ok(
      addWrite(graphOf(source), { scope: [1], to: { path: 'lines', field: 'n' }, value: lit('1') }),
    );
    expect(reprint(edited, source)).toContain(
      "    for (const sg of inn.all('SG25')) {\n      out.add('lines', {\n        n: '1',\n      });\n    }\n",
    );
  });

  it('WP-831 AC2 a statement ended without `;` gets one only before a step that would continue it', async () => {
    // WP-834: `[v].join()` and `String(v)` are calls the canvas cannot follow, so the canvas
    // allows no move here; how a moved step prints does not depend on that, so the move is made
    // unchecked, as test/edits.ts does for the WP-831 properties.
    const source = mapping(`    const out = ctx.newDoc();
    const w = inn.value('BGM', '1225')
    const v = inn.value('BGM', '1004');
    [v].join()
    out.set('header', { orderNumber: String(v), orderDate: String(w) })
    return out`);
    const graph = graphOf(source);
    expect(isEditFailure(moveStep(graph, [1], 2))).toBe(true);
    const moved = withBody(graph, [], (b) => [b[0], b[2], b[1], ...b.slice(3)] as Step[]);
    const printed = printMapping(moved, { original: source });
    expect(printed).toContain("    const w = inn.value('BGM', '1225');\n    [v].join()\n");
    expect(printed).toContain(
      "    const out = ctx.newDoc();\n    const v = inn.value('BGM', '1004');\n",
    );
    expect(withoutSpans(graphOf(printed))).toEqual(withoutSpans(moved));
    expect(await behaviour(printed)).toEqual(await behaviour(printMapping(moved)));
    // A safe neighbour leaves the statement as written.
    const added = reprint(
      ok(addVariable(graph, { scope: [], name: 'bgm', from: { path: 'BGM', field: '1004' } })),
      source,
    );
    expect(added).toContain(
      "    out.set('header', { orderNumber: String(v), orderDate: String(w) })\n    const bgm",
    );
  });
  it('WP-831 AC2 REQ-WEB-015 with Windows line endings, every edit keeps one line ending (review round 1)', () => {
    const crlf = SECTION_10.replace(/\n/g, '\r\n');
    const edits: Array<[string, (g: MappingGraph) => EditResult]> = [
      [
        'insert',
        (g) => addVariable(g, { scope: [], name: 'bgm', from: { path: 'BGM', field: '1225' } }),
      ],
      [
        'insert in a loop',
        (g) =>
          addWrite(g, { scope: [4], to: { path: 'notes/note', field: 'text' }, value: ref('po') }),
      ],
      ['remove', (g) => removeStep(g, [2])],
      ['move', (g) => moveStep(g, [2], 3)],
      [
        'change',
        (g) => addWrite(g, { scope: [], to: { path: 'header', field: 'note' }, value: lit('x') }),
      ],
    ];
    for (const [kind, edit] of edits) {
      const printed = reprint(ok(edit(graphOf(crlf))), crlf);
      expect(printed, kind).not.toMatch(/(?<!\r)\n/);
      // The same text as the edit of the LF source, line ending aside.
      const lf = printMapping(ok(edit(section10())), { original: SECTION_10 });
      expect(printed, kind).toBe(lf.replace(/\n/g, '\r\n'));
    }
  });
});

describe('WP-831 AC3 comments survive an edit of a neighbouring step', () => {
  const source = mapping(`    const out = ctx.newDoc();
    // leading: the order number
    /* a multi-line block comment
         keeps its inner indentation
     */
    const po = inn.value('BGM', /* inner */ '1004'); // trailing po
    for (const sg of inn.all('SG25')) { // the loop
      const item = sg.one('LIN')?.get('1082'); // trailing item
      // end of the loop body
    }
    out.set('header', { orderNumber: po });
    return out;
    // end of the map body`);
  const COMMENTS = [
    '    // leading: the order number\n    /* a multi-line block comment\n         keeps its inner indentation\n     */\n',
    '/* inner */',
    '// trailing po',
    '// the loop',
    '// trailing item',
    '      // end of the loop body\n    }',
    '    return out;\n    // end of the map body\n  },',
  ];
  const keepsAll = (printed: string) => {
    for (const c of COMMENTS) expect(printed).toContain(c);
  };

  it('WP-831 AC3 REQ-WEB-015 a write added in the loop keeps the end-of-block, trailing and inner comments', () => {
    const edited = ok(
      addWrite(graphOf(source), {
        scope: [2],
        to: { path: 'lines/line', field: 'item' },
        value: ref('item'),
      }),
    );
    const printed = reprint(edited, source);
    keepsAll(printed);
    expect(printed).toContain(
      "// trailing item\n      out.add('lines/line', {\n        item: item,\n      });\n      // end of the loop body",
    );
  });

  it('WP-831 AC3 REQ-WEB-015 removing, joining and moving neighbours keep the comments', () => {
    const graph = graphOf(source);
    keepsAll(reprint(ok(removeStep(graph, [3])), source));
    const joined = ok(
      addWrite(graph, { scope: [], to: { path: 'header', field: 'orderDate' }, value: lit('d') }),
    );
    keepsAll(reprint(joined, source));
    const moved = ok(moveStep(graph, [2], 3));
    keepsAll(reprint(moved, source));
  });

  it('WP-831 AC3 a changed step keeps the comments around it', () => {
    const graph = graphOf(source);
    const step = graph.body[1] as Step & { kind: 'bind' };
    const { span: _span, ...changed } = step;
    const edited = {
      ...graph,
      body: graph.body.map((s, i) => (i === 1 ? { ...changed, value: lit('X') } : s)),
    };
    const printed = reprint(edited as MappingGraph, source);
    expect(printed).toContain(
      "         keeps its inner indentation\n     */\n    const po = 'X'; // trailing po\n",
    );
  });

  it('WP-831 AC3 a changed note is printed in the library style, block comments keep inner lines', () => {
    const graph = graphOf(source);
    const step = graph.body[1] as Step;
    const { span: _span, ...changed } = step;
    const edited = {
      ...graph,
      body: graph.body.map((s, i) =>
        i === 1 ? { ...changed, note: '/* new\n       inner */' } : s,
      ),
    };
    const printed = printMapping(edited as MappingGraph, { original: source });
    expect(printed).toContain(
      "    const out = ctx.newDoc();\n    /* new\n       inner */\n    const po = inn.value('BGM', '1004'); // trailing po\n",
    );
  });
});

describe('WP-831 deliverable 3 literals keep their source spelling', () => {
  const source = mapping(`    const out = ctx.newDoc();
    const n = 0x10;
    out.set("header", { orderNumber: "PO-1", orderDate: String(1_000) });
    return out;`);

  it('WP-831 untouched literals in an unchanged step keep their spelling', () => {
    const graph = graphOf(source);
    const printed = reprint(ok(removeStep(graph, [1])), source);
    expect(printed).toContain(
      'out.set("header", { orderNumber: "PO-1", orderDate: String(1_000) });',
    );
  });

  it('WP-831 untouched literals in a changed step keep their spelling', () => {
    const edited = ok(
      addWrite(graphOf(source), { scope: [], to: { path: 'header', field: 'n' }, value: ref('n') }),
    );
    const printed = reprint(edited, source);
    expect(printed).toContain(
      '    out.set("header", {\n      orderNumber: "PO-1",\n      orderDate: String(1_000),\n      n: n,\n    });',
    );
    expect(printed).toContain('const n = 0x10;');
    // The library style keeps them too, so print and parse stay a fixed point.
    expect(printMapping(graphOf(source))).toContain('const n = 0x10;');
  });

  it('WP-831 a spelling that no longer means the value is not printed', () => {
    const graph = graphOf(source);
    const bind = graph.body[1] as Step & { kind: 'bind' };
    expect(bind.value).toEqual({ kind: 'lit', value: 16, raw: '0x10' });
    const stale = (raw: string, value: string | number): string => {
      const { span: _span, ...rest } = bind;
      const edited = {
        ...graph,
        body: [
          graph.body[0],
          { ...rest, value: { kind: 'lit', value, raw } },
          ...graph.body.slice(2),
        ],
      };
      return printMapping(edited as MappingGraph, { original: source }).split('\n')[7] as string;
    };
    expect(stale('0x10', 17)).toBe('    const n = 17;');
    expect(stale('"a"', 'b')).toBe("    const n = 'b';");
    expect(stale('"\\x41\\u{42}\\u0043\\n"', 'ABC\n')).toBe(
      '    const n = "\\x41\\u{42}\\u0043\\n";',
    );
    expect(stale("'\\101'", 'A')).toBe("    const n = 'A';");
    expect(stale('`t`', 't')).toBe('    const n = `t`;');
    expect(stale('`\\t`', '\t')).toBe("    const n = '\\t';");
    expect(stale('1; f()', 1)).toBe('    const n = 1;');
  });
});
