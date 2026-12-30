import { afterAll, describe, expect, it } from 'vitest';
import { type Expr, printStep } from '../src/index.ts';
import { closeSandbox, mapping, sameBehaviour } from './helpers.ts';

afterAll(closeSandbox);

// Runs `values` (an expression) as written and as printed, after `a` (BGM 1004, 'PO-1'), `v` (a
// let) and `missing` (null) are bound; returns the printed script.
async function check(values: string, statements = ''): Promise<string> {
  return sameBehaviour(
    mapping(`    const out = ctx.newDoc();
    const a = inn.value('BGM', '1004');
    let v = 1;
    const missing = inn.one('NOPE');
    ${statements}
    out.set('header', { orderNumber: JSON.stringify([${values}]) });
    return out;`),
  );
}

describe('WP-830 AC2 the two parenthesis gaps of the spike', () => {
  it('WP-830 AC2 (new Date).toISOString() keeps its parentheses', async () => {
    const printed = await check('(new Date).toISOString(), (new Date).getTime().toString()');
    expect(printed).toContain('(new Date).toISOString()');
    expect(printed).not.toContain('new Date.');
  });

  it('WP-830 AC2 (a?.b!).c() keeps its parentheses, so a missing node still throws', async () => {
    const printed = await check('(missing?.rec!).trim()');
    expect(printed).toContain('(missing?.rec!).trim()');
  });

  it('WP-830 AC2 (a?.b!).c() on a present node gives the same value', async () => {
    const printed = await check(
      "(inn.one('BGM')?.rec!).toLowerCase(), (inn.one('BGM')?.rec)!.trim()",
    );
    expect(printed).toContain("(inn.one('BGM')?.rec!).toLowerCase()");
  });

  it('WP-830 AC2 an optional element access and call keep their chains', async () => {
    const printed = await check(
      "missing?.[0].f(), (missing?.[0]!)?.f(), (inn.all('BGM')?.[0]!).get('1004')",
    );
    expect(printed).toContain('missing?.[0].f()');
    expect(printed).toContain("(inn.all('BGM')?.[0]!).get('1004')");
  });
});

// One row per precedence level the printer assigns (`Level` in model.ts), in the contexts that
// need parentheses: a call target (4), an operand (3) and an argument or element (1).
// [row, values, text the printed script keeps]
const ROWS: Array<[string, string, string]> = [
  ['level 0: a comma expression as an argument', 'String((1, 2)), [(3, 4)]', 'String((1, 2))'],
  ['level 1: an assignment as a call target', '(v = 2).toString(), v', '(v = 2).toString()'],
  ['level 1: an arrow as a call target', '(() => a).call(null)', '(() => a).call(null)'],
  [
    'level 1: a conditional as a call target and an operand',
    "(a ? 'x' : 'y').trim(), (a ? 'x' : 'y') + 'z', !(a ? 0 : 1)",
    "(a ? 'x' : 'y') + 'z'",
  ],
  ['level 1: a spread argument', "String(...['s']), [a].concat(...[[1]])", "String(...['s'])"],
  [
    'level 2: an operator the graph does not model',
    "(1 * 2).toString(), (1 < 2) + 'x', !(1 > 2)",
    '(1 * 2).toString()',
  ],
  [
    'level 2: as and satisfies',
    "(a as string).trim(), (a satisfies string | null) ?? 'n'",
    '(a as string).trim()',
  ],
  [
    'level 2: the graph operators as targets and operands',
    "('a' + a).trim(), !('a' === a), (a ?? 'x') || 'y', (a || 'x') ?? 'y', (a && 'x') === 'x'",
    "('a' + a).trim()",
  ],
  [
    'level 2: + keeps the grouping of its operands',
    "1 + (2 + 'x'), (1 + 2) + 'x', 'x' + (1 + 2)",
    "1 + (2 + 'x')",
  ],
  [
    'level 3: unary operators as targets and operands',
    "(-1).toString(), (typeof a).trim(), (void 0) ?? 'u', (v++).toString(), -(-1)",
    '(-1).toString()',
  ],
  ['level 3: a not as a call target', '(!a).toString(), !!a, !(!a)', '(!a).toString()'],
  [
    'level 3: a number literal as a call target',
    '(1).toFixed(2), (1.5).toFixed(0)',
    '(1).toFixed(2)',
  ],
  [
    'level 3: object and function expressions as call targets',
    "({ k: 'v' }).toString(), (function () { return 1; }).call(null), ({}).constructor.name",
    '}).toString()',
  ],
  [
    'level 3: new without arguments as a call target',
    '(new Date).toISOString()',
    '(new Date).toISOString()',
  ],
  [
    'level 4: new with arguments, members and templates need no parentheses',
    // biome-ignore lint/suspicious/noTemplateCurlyInString: mapping source text
    "(new Date(0)).toISOString(), (a)?.trim(), (`t${a}`).trim(), (inn.one('BGM'))?.get('1004')",
    'new Date(0).toISOString()',
  ],
];

describe('WP-830 AC2 the precedence table, one test per row', () => {
  for (const [row, values, expected] of ROWS) {
    it(`WP-830 AC2 ${row}`, async () => {
      expect(await check(values)).toContain(expected);
    });
  }

  it('WP-830 AC2 an expression statement that would start like a block keeps its parentheses', async () => {
    const printed = await check('v', "({ x: 'y' }['x'].trim());\n    (function () {}.call(null));");
    expect(printed).toContain("({ x: 'y' }['x'].trim());");
    expect(printed).toContain('(function () {}).call(null);');
  });

  it('WP-830 AC2 a statement ended by automatic semicolon insertion stays ended', async () => {
    // `v = 2` then `1..toFixed(1)`: printed as `(1.).toFixed(1)` (the literal keeps its spelling,
    // WP-831), which must not call `2(1.)`.
    const printed = await check('v', 'v = 2\n    1..toFixed(1)');
    expect(printed).toContain('v = 2;\n    (1.).toFixed(1);');
  });

  // Review round 1: the last body of a block-less compound statement can end by ASI too.
  const BLOCKLESS: Array<[string, string]> = [
    ['if', 'if (!a) v = 2'],
    ['if/else', 'if (a) v = 1\n    else v = 2'],
    ['for', 'for (let i = 0; i < 1; i++) v = i'],
    ['for...of', 'for (const i of [3]) v = i'],
    ['for...in', 'for (const k in { p: 1 }) v = k'],
    ['while', 'while (v < 5) v = 5'],
    ['labelled', 'lbl: v = 6'],
    ['nested', 'if (a) for (const i of [7]) lbl: v = i'],
  ];
  for (const [kind, statement] of BLOCKLESS) {
    it(`WP-830 AC2 a block-less ${kind} body ended by automatic semicolon insertion stays ended`, async () => {
      const printed = await check('v', `${statement}\n    1..toFixed(1)`);
      expect(printed).toMatch(/;\n {4}\(1\.\)\.toFixed\(1\);/);
    });
  }

  it('WP-830 AC2 a block-less body that ends in a block gets no extra semicolon', async () => {
    const printed = await check('v', 'if (a) {\n      v = 1;\n    }\n    1..toFixed(1)');
    expect(printed).toContain('    }\n    (1.).toFixed(1);');
  });

  it('WP-830 AC2 a lone surrogate with no source spelling is printed escaped (review round 1)', () => {
    const value = (v: string): Expr => ({ kind: 'lit', value: v });
    const step = printStep({
      kind: 'effect',
      expr: {
        kind: 'call',
        target: null,
        method: 'f',
        optional: false,
        args: [value('\ud800'), value('a\udfffb')],
      },
    });
    expect(step).toBe(String.raw`f('\ud800', 'a\udfffb');`);
  });

  it('WP-830 AC2 string literals keep their value whatever they contain', async () => {
    const printed = await check(String.raw`'q\'"\\', "\n\r\t\u2028\u0000\x7f", '\uD800', 'é'`);
    // Each literal keeps its spelling (WP-831); the lone surrogate stays escaped.
    expect(printed).toContain(String.raw`'q\'"\\', "\n\r\t\u2028\u0000\x7f", '\uD800', 'é'`);
  });
});
