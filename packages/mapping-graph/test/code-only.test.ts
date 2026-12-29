import { afterAll, describe, expect, it } from 'vitest';
import { isParseFailure, type Step } from '../src/index.ts';
import { parseMapping } from '../src/parse.ts';
import { closeSandbox, graphOf, mapping, readRepoFile, sameBehaviour } from './helpers.ts';

afterAll(closeSandbox);

/** The rows of the spike's coverage table (docs/spikes/visual-mapping.md, section 2) by class. */
function coverageRows(cls: string): string[] {
  const report = readRepoFile('docs/spikes/visual-mapping.md');
  const section = report.slice(report.indexOf('## 2. Construct coverage'));
  const table = section.slice(0, section.indexOf('\n## ', 1));
  return table
    .split('\n')
    .map((line) => /^\| `([^`]+)` \| ([^|]+) \|/.exec(line))
    .filter((m): m is RegExpExecArray => m !== null && (m[2] as string).trim() === cls)
    .map((m) => m[1] as string);
}

const codeSteps = (steps: Step[]): string[] =>
  steps.flatMap((s) => {
    if (s.kind === 'code') return [s.text];
    if (s.kind === 'loop') return codeSteps(s.body);
    return [];
  });

/** A `map` body per code-only row; each listed text must come back as one verbatim code step. */
const CODE_ONLY: Record<string, { body: string; prefix?: string; code: string[] }> = {
  'helper functions': {
    prefix: "function upper(s: string | null): string {\n  return (s ?? '').toUpperCase();\n}",
    body: `    function local(x: string) {
      return \`<\${x}>\`;
    }
    const out = ctx.newDoc();
    out.set('header', { orderNumber: local(upper(inn.value('BGM', '1004'))) });
    return out;`,
    // biome-ignore lint/suspicious/noTemplateCurlyInString: mapping source text
    code: ['function local(x: string) {\n      return `<${x}>`;\n    }'],
  },
};

describe('WP-830 AC4 constructs outside the graph stay verbatim code', () => {
  it('WP-830 AC4 every code-only row of the coverage table has a test', () => {
    expect(coverageRows('code-only').sort()).toEqual(
      ['defineHook', ...Object.keys(CODE_ONLY)].sort(),
    );
  });

  for (const [row, { body, prefix, code }] of Object.entries(CODE_ONLY)) {
    it(`WP-830 AC4 code-only row ${row}: kept as exact source text`, async () => {
      const source = mapping(body, prefix);
      const graph = graphOf(source);
      expect(codeSteps(graph.body)).toEqual(code);
      if (prefix) expect(graph.preamble).toContain(prefix);
      const printed = await sameBehaviour(source);
      for (const text of code) expect(printed).toContain(text);
    });
  }

  it('WP-830 AC4 code-only row defineHook: a hook module has no graph and stays in the code view', () => {
    const hook = `import { defineHook } from '@spur/mapping-sdk';
export default defineHook({ kind: 'outboundFilename', filename(file, ctx) { return 'x'; } });
`;
    const result = parseMapping(hook);
    expect(isParseFailure(result) && result.reason).toMatch(/defineMapping/);
  });

  it('WP-830 AC4 statements the graph cannot show are code steps with their exact text', async () => {
    const statements = [
      'let segments = 0;\n    segments += 2;',
      "const { rec, f = 1 } = inn.one('BGM') ?? { rec: 'none' };",
      'const [first, , third = 3] = [1, 2];',
      'outer: for (const x of [1, 2]) {\n      for (const y of [3, 4]) {\n        if (y === 4) continue outer;\n        segments += x * y;\n      }\n    }',
      'var legacy = 1;',
      'if (segments > 2) {\n      segments = 0;\n    } else segments = 1;',
      "try {\n      JSON.parse('{');\n    } catch {\n      segments = -1;\n    }",
      'let typed: number = 2;',
      'const a = 1, b = 2;',
      'for (const z of [1]) segments += z;',
    ];
    const source = mapping(`    ${statements.join('\n    ')}
    const out = ctx.newDoc();
    out.set('header', { orderNumber: JSON.stringify([segments, rec, f, first, third, legacy, typed, a, b]) });
    return out;`);
    const code = codeSteps(graphOf(source).body);
    expect(code).toContain('segments += 2;');
    expect(code).toContain("const { rec, f = 1 } = inn.one('BGM') ?? { rec: 'none' };");
    expect(code).toContain('const [first, , third = 3] = [1, 2];');
    expect(code.find((c) => c.startsWith('outer:'))).toBe(statements[3]);
    expect(code).toContain('var legacy = 1;');
    expect(code).toContain('let typed: number = 2;');
    expect(code).toContain('for (const z of [1]) segments += z;');
    const printed = await sameBehaviour(source);
    expect(printed).toContain(statements[3]);
  });

  it('WP-830 AC4 expressions the graph cannot show are code expressions with their exact text', () => {
    const graph = graphOf(
      mapping(`    const t = a ? b : c;
    const s = { ...o, k: 1 };
    const g = ctx.state.get<string>('ns', 'k');
    const h = [1, , 2];
    const i = 1e999;
    return [t, s, g, h, i];`),
    );
    const values = graph.body.flatMap((s) => (s.kind === 'bind' ? [s.value] : []));
    expect(values).toEqual([
      { kind: 'code', text: 'a ? b : c', level: 1 },
      { kind: 'code', text: '{ ...o, k: 1 }', level: 3 },
      { kind: 'code', text: "ctx.state.get<string>('ns', 'k')", level: 4 },
      { kind: 'code', text: '[1, , 2]', level: 4 },
      { kind: 'code', text: '1e999', level: 3 },
    ]);
  });
});

describe('WP-830 parseMapping refuses what it cannot print back', () => {
  const failure = (source: string) => {
    const result = parseMapping(source);
    if (!isParseFailure(result)) throw new Error('expected a failure');
    return result;
  };

  it('WP-830 a syntax error is a failure with its span', () => {
    const source = mapping('    const x = (;\n    return x;');
    const result = failure(source);
    expect(result.reason).toMatch(/^syntax error: /);
    expect(result.span?.start).toBe(source.indexOf('(;') + 1);
  });

  for (const mix of [
    'x ?? y || z',
    'x || y ?? z',
    'x ?? y && z',
    'x && y ?? z',
    'f(x ?? (y || z) && w ?? v)',
  ]) {
    it(`WP-830 \`${mix}\` is a syntax error in JavaScript, so it is refused`, () => {
      const source = mapping(`    const x = 1, y = 2, z = 3, w = 4, v = 5;\n    return [${mix}];`);
      const result = failure(source);
      expect(result.reason).toMatch(/`\?\?` cannot be mixed/);
      expect(result.span?.start).toBeGreaterThan(source.indexOf('return ['));
    });
  }

  it('WP-830 a statement without `;` before a line starting with ( [ or a template is refused', () => {
    // Parsers disagree there: esbuild reads `v++[0].join()`, TypeScript inserts a `;`.
    for (const body of [
      'let v = 1;\n    v = v++\n    [0].join();',
      'let v = 1;\n    const w = v++\n    `t`.trim();',
      'let v = 1;\n    s: v = v++\n    (0).toString();',
    ]) {
      expect(failure(mapping(body)).reason).toMatch(/without `;`/);
    }
    expect(isParseFailure(parseMapping(mapping('let v = 1;\n    v = v++;\n    [0].join();')))).toBe(
      false,
    );
  });

  it('WP-830 `??` with parenthesised `||` and `&&` operands is accepted', () => {
    const source = mapping('    return [(x ?? y) || z, x ?? (y && z), (x || y) ?? z];');
    expect(isParseFailure(parseMapping(source))).toBe(false);
  });

  it('WP-830 extra defineMapping fields, non-literal refs and decorated map methods are refused', () => {
    const def = (inner: string) =>
      `import { defineMapping } from '@spur/mapping-sdk';\nexport default defineMapping({ ${inner} });\n`;
    const from = "from: { editype: 'edifact', messageType: 'X' }";
    const to = "to: { editype: 'json', messageType: 'Y' }";
    const map = 'map(inn, ctx) { return ctx.newDoc(); }';
    expect(isParseFailure(parseMapping(def(`${from}, ${to}, ${map}`)))).toBe(false);
    expect(failure(def(`${from}, ${to}, ${map}, extra: 1`)).reason).toMatch(/exactly/);
    expect(failure(def(`from: REF, ${to}, ${map}`)).reason).toMatch(/editype/);
    expect(failure(def(`${from}, ${to}, async ${map}`)).reason).toMatch(/method/);
    expect(failure(def(`${from}, ${to}, map: (i, c) => c.newDoc()`)).reason).toMatch(/method/);
    expect(failure('export const x = 1;\n').reason).toMatch(/defineMapping/);
    expect(failure(`${def(`${from}, ${to}, ${map}`)}const after = 1;\n`).reason).toMatch(
      /end with/,
    );
  });

  it('WP-830 each step carries the span of its statement (for WP-831)', () => {
    const source = mapping(
      "    // first\n    const po = inn.value('BGM', '1004');\n    return [po];",
    );
    const [bind, ret] = graphOf(source).body;
    expect(source.slice(bind?.span?.start, bind?.span?.end)).toBe(
      "const po = inn.value('BGM', '1004');",
    );
    expect(bind?.note).toBe('// first');
    expect(source.slice(ret?.span?.start, ret?.span?.end)).toBe('return [po];');
  });

  it('WP-830 map parameters keep their written form', () => {
    const graph = graphOf(
      mapping('    return [];').replace('map(inn, ctx)', 'map(input: unknown, c)'),
    );
    expect(graph.params).toEqual(['input: unknown', 'c']);
  });
});
