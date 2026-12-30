import type { ScriptInput } from '@spur/ports';
import { scriptInput } from '@spur/ports/contract';
import * as fc from 'fast-check';

// WP-830 deliverable 3: generated mapping scripts for the generate-and-compare property. The
// grammar covers what the graph models (reads, writes, loops, guards, calls, objects, arrays,
// templates, `!`, `||`, `&&`, `??`, `===`, `!==`, `+`) and code around it: other operators,
// optional chains (`a?.[0].f()`), `!`, `as`, ternaries, arrows, spreads, holes, `new`, labelled
// loops, destructuring, assignments, comments and statements ended by automatic semicolon
// insertion. Parentheses are written where JavaScript needs them and, at random, where it does
// not, so the parser's dropping and the printer's restoring of them are both exercised.

/** An expression's text and its JavaScript precedence (higher binds tighter). */
interface Gen {
  text: string;
  level: number;
}

const COMMA = 1;
const ASSIGN = 2; // also arrows, conditionals, spreads
const UNARY = 15;
const POSTFIX = 16; // and `new X` without arguments
const CALL = 17;
const PRIMARY = 18;

/** Binary operators: precedence and the least precedence of each operand. */
const BINARY: Array<{ op: string; level: number; left: number; right: number }> = [
  { op: '||', level: 4, left: 5, right: 5 },
  { op: '&&', level: 5, left: 6, right: 6 },
  { op: '??', level: 4, left: 6, right: 6 },
  { op: '|', level: 6, left: 7, right: 7 },
  { op: '&', level: 8, left: 9, right: 9 },
  { op: '===', level: 9, left: 10, right: 10 },
  { op: '!==', level: 9, left: 10, right: 10 },
  { op: '==', level: 9, left: 10, right: 10 },
  { op: '<', level: 10, left: 11, right: 11 },
  { op: 'in', level: 10, left: 11, right: 11 },
  { op: '<<', level: 11, left: 12, right: 12 },
  { op: '+', level: 12, left: 13, right: 13 },
  { op: '-', level: 12, left: 13, right: 13 },
  { op: '*', level: 13, left: 14, right: 14 },
  { op: '%', level: 13, left: 14, right: 14 },
  { op: '**', level: 14, left: POSTFIX, right: 14 },
];

/** `g` where precedence `min` is needed: in parentheses when needed, else when `extra` says so. */
const put = (g: Gen, min: number, extra: boolean): string =>
  g.level < min || (extra && g.level < PRIMARY) ? `(${g.text})` : g.text;

const gen = (text: string, level: number): Gen => ({ text, level });

/** `g` before `.name`: a number needs `(1).x` and `new X` needs `(new X).y`. */
const asTarget = (g: Gen, extra: boolean): string =>
  /^[\d.]/.test(g.text) || g.level === POSTFIX ? `(${g.text})` : put(g, CALL, extra);

const comment = fc.constantFrom('', '', '', ' /* c */', ' /* a*b */');

const stringLiteral = fc
  .tuple(
    fc.string({
      unit: fc.constantFrom('a', 'Z', ' ', "'", '"', '\\', '\n', '\u2028', 'é', '😀', '\0', '$'),
      maxLength: 6,
    }),
    fc.boolean(),
  )
  .map(([s, double]) =>
    double
      ? JSON.stringify(s)
      : `'${s.replace(/[\\'\n\u2028]/g, (c) => (c === '\n' ? '\\n' : c === '\u2028' ? '\\u2028' : `\\${c}`))}'`,
  );

const numberLiteral = fc.constantFrom(
  '0',
  '1',
  '2',
  '10',
  '1.5',
  '.5',
  '0x1f',
  '1_000',
  '1e3',
  '2e-3',
  '1e999',
  '0b101',
);

/** Names in scope everywhere (bound before the generated statements). */
const NAMES = ['a', 'v', 'node', 'missing', 'items', 'obj', 'r'];

function atoms(inLoop: boolean): fc.Arbitrary<Gen> {
  return fc.oneof(
    {
      weight: 3,
      arbitrary: fc
        .constantFrom(...NAMES, ...(inLoop ? ['it', 'it'] : []))
        .map((n) => gen(n, PRIMARY)),
    },
    { weight: 2, arbitrary: stringLiteral.map((t) => gen(t, PRIMARY)) },
    { weight: 2, arbitrary: numberLiteral.map((t) => gen(t, PRIMARY)) },
    fc.constantFrom('true', 'false', 'null', 'undefined').map((t) => gen(t, PRIMARY)),
    fc
      .constantFrom(
        "inn.value('BGM', '1004')",
        "inn.one('NOPE')",
        "inn.one('BGM')",
        "inn.all('SG25')",
        "inn.count('SG25')",
        'inn.editype',
        'ctx.route.code',
        'ctx.partners.from.code',
        'ctx.envelope.test',
        'new Date(0)',
        "ctx.counters.next('c')",
        "ctx.state.get('n', 'k')",
        "ctx.fmt.pad('7', 3, '0')",
        ...(inLoop ? ["it?.get('1082')", "it?.one('LIN')?.get('1082')", 'it?.rec'] : []),
      )
      .map((t) => gen(t, CALL)),
    fc.constant(gen('new Date', POSTFIX)),
  );
}

const memo = new Map<string, fc.Arbitrary<Gen>>();

/** Expressions up to `depth` levels deep. */
export function expression(depth: number, inLoop: boolean): fc.Arbitrary<Gen> {
  const key = `${depth}/${inLoop}`;
  const known = memo.get(key);
  if (known) return known;
  if (depth === 0) return atoms(inLoop);
  const sub = expression(depth - 1, inLoop);
  const extra = fc.boolean();
  const target = fc.tuple(sub, extra).map(([g, x]) => asTarget(g, x));
  const arg = fc.tuple(sub, extra).map(([g, x]) => put(g, ASSIGN, x));
  // Rare risky shapes (a member of null, a spread of a non-iterable) end a script with an error,
  // which is compared too; common safe ones let the rest of the script run.
  const spread = fc.oneof(
    { weight: 4, arbitrary: arg.map((t) => `...[${t}]`) },
    fc.constant('...items'),
    fc.tuple(sub, extra).map(([g, x]) => `...${put(g, ASSIGN, x)}`),
  );
  const args = fc.array(fc.oneof({ weight: 5, arbitrary: arg }, spread), { maxLength: 2 });
  const member = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.constantFrom('?.length', '?.rec', '?.[0]', '?.[0]!', '!', '?.[0]?.f?.()'),
    },
    fc.constantFrom('.length', '.rec', '[0]', '!.rec', '?.[0].f()'),
  );
  const method = fc.oneof(
    {
      weight: 6,
      arbitrary: fc.constantFrom(
        '?.toString?.(',
        '?.trim?.(',
        '?.at?.(0',
        "?.get?.('1004'",
        '?.concat?.(1',
      ),
    },
    fc.constantFrom('.toString(', '.trim(', '.trim?.('),
  );
  // Parentheses that end an optional chain: `(a?.b!).c` throws where `a?.b!.c` does not.
  const closedChain = fc
    .tuple(
      target,
      fc.constantFrom('?.rec!', '?.[0]', '?.rec', '?.[0]!', '?.at?.(0)!'),
      fc.constantFrom('.length', '.toString()'),
    )
    .map(([t, chain, tail]) => gen(`(${t}${chain})${tail}`, CALL));
  const result = fc.oneof(
    { weight: 2, arbitrary: atoms(inLoop) },
    // Members and calls, optional or not.
    {
      weight: 4,
      arbitrary: fc.tuple(target, member).map(([t, m]) => gen(`${t}${m}`, CALL)),
    },
    {
      weight: 4,
      arbitrary: fc.tuple(target, method).map(([t, m]) => gen(`${t}${m})`, CALL)),
    },
    {
      weight: 2,
      arbitrary: fc
        .tuple(fc.constantFrom('String', 'JSON.stringify', 'Math.max', 'show', 'Boolean'), args)
        .map(([f, as]) => gen(`${f}(${as.join(', ')})`, CALL)),
    },
    closedChain,
    // Operators.
    {
      weight: 4,
      arbitrary: fc
        .tuple(fc.constantFrom(...BINARY), sub, sub, extra, extra, comment)
        .map(([b, l, r, xl, xr, c]) =>
          // `x in y` throws unless y is an object.
          gen(
            `${put(l, b.left, xl)}${c} ${b.op} ${b.op === 'in' ? 'obj' : put(r, b.right, xr)}`,
            b.level,
          ),
        ),
    },
    {
      weight: 2,
      arbitrary: fc
        .tuple(fc.constantFrom('!', '!', '-', '+', '~', 'typeof ', 'void '), sub, extra)
        .map(([op, g, x]) => {
          const operand = put(g, UNARY, x);
          // `- -x` and `+ +x`, not the `--x` and `++x` operators.
          return gen(
            `${op}${/^[-+]/.test(operand) && /[-+]$/.test(op) ? ' ' : ''}${operand}`,
            UNARY,
          );
        }),
    },
    fc.tuple(sub, extra).map(([g, x]) => gen(`${put(g, 11, x)} as any`, 10)),
    fc
      .tuple(sub, sub, sub, extra)
      .map(([c, t, e, x]) =>
        gen(`${put(c, 3, x)} ? ${put(t, ASSIGN, false)} : ${put(e, ASSIGN, false)}`, ASSIGN),
      ),
    fc.tuple(sub, extra).map(([g, x]) => gen(`v = ${put(g, ASSIGN, x)}`, ASSIGN)),
    fc.constantFrom('v++', '++v').map((t) => gen(t, t.startsWith('+') ? UNARY : POSTFIX)),
    fc
      .tuple(sub, sub)
      .map(([l, r]) => gen(`${put(l, ASSIGN, false)}, ${put(r, ASSIGN, false)}`, COMMA)),
    // Functions and literals.
    fc.tuple(sub, extra).map(([g, x]) => {
      const body = put(g, ASSIGN, x);
      return gen(`(x) => ${body.startsWith('{') ? `(${body})` : body}`, ASSIGN);
    }),
    fc
      .tuple(sub, extra)
      .map(([g, x]) => gen(`function () { return ${put(g, COMMA, x)}; }`, PRIMARY)),
    fc
      .array(fc.tuple(fc.constantFrom('k', "'q-k'", 'n1', '"s"'), arg), { maxLength: 3 })
      .chain((fields) =>
        fc
          .constantFrom('', ', ...obj')
          .map((spread) =>
            gen(
              `{ ${fields.map(([k, v]) => `${k}: ${v}`).join(', ')}${fields.length === 0 ? spread.slice(2) : spread} }`,
              PRIMARY,
            ),
          ),
      ),
    fc
      .tuple(args, fc.constantFrom('', '', ', ', ', , '))
      .map(([items, hole]) => gen(`[${items.join(', ')}${items.length > 0 ? hole : ''}]`, PRIMARY)),
    fc
      .array(fc.tuple(sub, fc.constantFrom('', 'x', '\\n', '$', '\\`')), {
        minLength: 1,
        maxLength: 2,
      })
      .map((parts) => gen(`\`a${parts.map(([g, t]) => `\${${g.text}}${t}`).join('')}\``, PRIMARY)),
  );
  memo.set(key, result);
  return result;
}

const loopItems = fc.constantFrom(
  "inn.all('SG25')",
  'items',
  "[node, missing, inn.one('SG25')]",
  '[1, a]',
);

/** One statement of `map`, indented by `indent`. `loops` are the labels of enclosing loops. */
function statement(depth: number, loops: string[]): fc.Arbitrary<string> {
  const inLoop = loops.length > 0;
  const e = expression(2, inLoop);
  const text = e.map((g) => put(g, ASSIGN, false));
  const parts: Array<fc.WeightedArbitrary<string> | fc.Arbitrary<string>> = [
    { weight: 6, arbitrary: text.map((t) => `r.push(${t});`) },
    { weight: 3, arbitrary: text.map((t) => `const g@ = ${t}; r.push(g@);`) },
    fc.tuple(e, fc.boolean()).map(([g, asi]) => `v = ${put(g, ASSIGN, false)}${asi ? '' : ';'}`),
    // Statements that may start with a token continuing an unterminated previous statement.
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          fc.constantFrom(
            '1..toFixed(1)',
            '[1].join()',
            '`t`.trim()',
            '(0).toString()',
            '!r.length',
          ),
          fc.boolean(),
        )
        .map(([t, asi]) => `${t}${asi ? '' : ';'}`),
    },
    text.map((t) => `[${t}].join();`),
    // Block-less bodies, maybe ended by automatic semicolon insertion.
    {
      weight: 2,
      arbitrary: fc
        .tuple(
          fc.constantFrom(
            'if (#) v = #',
            'if (#) v = #; else v = #',
            'if (#) r.push(#)\nelse v = #',
            'for (let i = 0; i < 2; i++) v = #',
            "while (v === 'w') v = #",
            's@: v = #',
            'if (#) for (const k in obj) v = #',
          ),
          fc.array(text, { minLength: 3, maxLength: 3 }),
          fc.boolean(),
          // Often followed by a statement the printer starts with a new `(`.
          fc.constantFrom('', '\n1..toFixed(1);', '\n2..toString();', '\n[0].join();'),
        )
        .map(([shape, [t, u, w], asi, next]) => {
          const values = [t, u, w];
          return `${shape.replace(/#/g, () => values.shift() as string)}${asi ? '' : ';'}${next}`;
        }),
    },
    fc
      .tuple(
        e,
        fc.constantFrom('.toString()', "['k']?.toString()", "['k'].toString()", '.k.trim()'),
      )
      .map(([g, m]) => {
        const t = `${asTarget(g, false)}${m}`;
        return /^(\{|function)/.test(t) ? `(${t});` : `${t};`;
      }),
    text.map((t) => `ctx.setBusinessRef(String(${t}));`),
    text.map((t) => `ctx.state.set('n', 'k', String(${t}));`),
    text.map((t) => `ctx.log.info(String(${t}));`),
    text.map((t) => `if (${t}) {\n  r.push('then');\n}`),
    text.map((t) => `if (${t}) return ctx.skip('skipped');`),
    fc
      .tuple(text, text)
      .map(([t, u]) => `const { k: d@ = ${t}, ...e@ } = { k: ${u} }; r.push(d@, e@);`),
    fc.tuple(text, text).map(([t, u]) => `const [d@, , e@ = ${t}] = [${u}, 1]; r.push(d@, e@);`),
    fc
      .constantFrom('// a note', '/* a block\n     note */')
      .chain((note) => text.map((t) => `${note}\nr.push(${t});`)),
  ];
  if (inLoop) {
    parts.push(
      { weight: 3, arbitrary: text.map((t) => `if (${t}) continue;`) },
      text.map((t) => `if (${t}) {\n  continue ${loops[0]};\n}`),
    );
  }
  if (depth > 0) {
    const label = `l${loops.length}`;
    parts.push(
      fc
        .tuple(
          loopItems,
          fc.boolean(),
          fc.array(statement(depth - 1, [...loops, label]), { minLength: 1, maxLength: 3 }),
          endComment,
        )
        .map(([items, labelled, body, end]) => {
          // A label only where `continue label` can name it; an unlabelled loop names the outer one.
          const head =
            labelled || body.some((s) => s.includes(`continue ${label}`)) ? `${label}: ` : '';
          return `${head}for (const it of ${items}) {\n${indent([...body, end].join('\n').trimEnd())}\n}`;
        }),
    );
  }
  // WP-831: blank lines before and comments after a statement, which a span-preserving print keeps.
  return fc
    .tuple(fc.constantFrom('', '', '', '\n'), fc.oneof(...parts), trailingComment)
    .map(([blank, s, after]) => `${blank}${s}${after}`);
}

/** A comment after a statement on its line (WP-831). */
const trailingComment = fc.constantFrom('', '', '', '', ' // after', ' /* after */');

/** Comments after the last statement of a block (WP-831). */
const endComment = fc.constantFrom('', '', '', '// end of block', '/* end\n   of block */');

const indent = (text: string): string =>
  text
    .split('\n')
    .map((l) => (l === '' ? l : `  ${l}`))
    .join('\n');

const PREAMBLE = `import { defineMapping } from '@spur/mapping-sdk';

/** Any value as text, so the output shows what the script computed. */
function show(value: unknown): string {
  try {
    const text = JSON.stringify(value, (_k, x) =>
      typeof x === 'function' || typeof x === 'symbol' || typeof x === 'bigint'
        ? \`<\${typeof x}>\`
        : x === undefined ? '<undefined>' : x,
    );
    return text ?? '<undefined>';
  } catch (error) {
    return \`<\${String(error)}>\`;
  }
}
`;

/**
 * A mapping module running `body` (statements) after the names the generator uses are bound;
 * `end` follows the last statement of `map`.
 */
export function generatedScript(body: string[], end = ''): string {
  const lines = [
    'const out = ctx.newDoc();',
    'const r: unknown[] = [];',
    'let v: unknown = 0;',
    "const a = inn.value('BGM', '1004');",
    "const node = inn.one('BGM');",
    "const missing = inn.one('NOPE');",
    "const items = inn.all('SG25');",
    "const obj = { k: 'o', n: 1 };",
    ...body,
    "out.set('header', { orderNumber: show(r), orderDate: show(v) });",
    'return out;',
    ...(end === '' ? [] : [end]),
  ];
  return `${PREAMBLE}
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
${numbered(lines.join('\n'))}
  },
});
`;
}

/** A whole mapping module. */
export const mappingScript: fc.Arbitrary<string> = fc
  .tuple(
    fc.array(statement(2, []), { minLength: 1, maxLength: 8 }),
    // Rarely, a syntax error the TypeScript parser accepts, which the parser must refuse.
    fc.oneof(
      { weight: 40, arbitrary: fc.constant(null) },
      fc.constantFrom('r.push(a ?? v || 1);', 'r.push(a && v ?? 1);'),
    ),
    endComment,
  )
  .map(([body, mix, end]) => generatedScript(mix === null ? body : [...body, mix], end));

/** Indents the body, and gives each line's `@` names one number unique in the script. */
function numbered(body: string): string {
  let n = 0;
  return body
    .split('\n')
    .map((l) => {
      const line = l.includes('@') ? l.replaceAll('@', String(n++)) : l;
      return line === '' ? line : `    ${line}`;
    })
    .join('\n');
}

const fieldValue = fc.constantFrom('', '0', '1', '2', 'PO-1', ' x ', 'ü');

/** An input document: BGM 1004 and up to three SG25 groups with LIN 1082. */
export const mappingInput: fc.Arbitrary<ScriptInput> = fc
  .tuple(fc.option(fieldValue), fc.array(fc.option(fieldValue), { maxLength: 3 }))
  .map(([po, lines]) =>
    scriptInput({
      document: {
        editype: 'edifact',
        messageType: 'ORDERS_D96A',
        tree: {
          rec: 'ROOT',
          f: {},
          c: [
            { rec: 'BGM', f: po === null ? {} : { '1004': po } },
            ...lines.map((l) => ({
              rec: 'SG25',
              f: {},
              c: [{ rec: 'LIN', f: l === null ? {} : { '1082': l } }],
            })),
          ],
        },
      },
    }),
  );
