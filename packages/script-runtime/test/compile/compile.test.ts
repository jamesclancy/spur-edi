import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { SDK_BINDING_GLOBAL, SDK_VERSION } from '../../src/abi.ts';
import { compileMapping } from '../../src/compile.ts';
import { compileFails, compileOk, evaluate, fixture, positionOf } from '../helpers.ts';

const orders = fixture('orders-to-json.ts');
const usesLib = fixture('uses-lib.ts');
const libModules = {
  '@lib/dates': fixture('lib/dates.ts'),
  '@lib/pad': fixture('lib/pad.ts'),
};

describe('AC1 section 10 example', () => {
  it('REQ-SCR-001 WP-527 AC1 the fixture is the section 10 example copied exactly', () => {
    const spec = readFileSync(
      new URL('../../../../specs/sections/10-mapping-scripts.md', import.meta.url),
      'utf8',
    );
    const example = /^## Example\n\n```ts\n([\s\S]*?)^```$/m.exec(spec)?.[1];
    expect(example).toBeDefined();
    expect(orders).toBe(example);
  });

  it('REQ-SCR-001 compiles the section 10 example to one script plus a source map', async () => {
    const result = await compileOk({ entry: { path: 'orders-to-json.ts', source: orders } });
    expect(result.compiledJs).toMatch(/^var __spurMapping = \(\(\) => \{/);
    expect(result.compiledJs).not.toMatch(/^\s*(import|export)\s/m);
    const map = JSON.parse(result.sourceMap) as {
      version: number;
      sources: string[];
      sourcesContent: string[];
    };
    expect(map.version).toBe(3);
    expect(map.sources).toContain('orders-to-json.ts');
    expect(map.sourcesContent[map.sources.indexOf('orders-to-json.ts')]).toBe(orders);
    expect(result.warnings).toEqual([]);
  });

  it('REQ-SCR-001 Q-217 carries sdkVersion and a sourceHash equal to the SHA-256 of the source', async () => {
    const result = await compileOk({ entry: { path: 'orders-to-json.ts', source: orders } });
    expect(result.sourceHash).toBe(createHash('sha256').update(orders, 'utf8').digest('hex'));
    expect(result.sourceHash).toMatch(/^[0-9a-f]{64}$/);
    const sdkPackage = JSON.parse(
      readFileSync(new URL('../../../mapping-sdk/package.json', import.meta.url), 'utf8'),
    ) as { version: string };
    expect(result.sdkVersion).toBe(sdkPackage.version);
    expect(SDK_VERSION).toBe(sdkPackage.version);
  });
});

describe('AC2 @lib modules', () => {
  it('REQ-SCR-001 Q-226 bundles @lib/dates when libModules holds it', async () => {
    const result = await compileOk({ entry: { path: 'uses-lib.ts', source: usesLib }, libModules });
    expect(result.compiledJs).toContain('function toIsoDate(');
    expect(result.compiledJs).toContain('padStart(2, "0")');
    expect(result.compiledJs).not.toContain('@lib/dates"');
    expect(JSON.parse(result.sourceMap).sources).toEqual(
      expect.arrayContaining(['uses-lib.ts', '@lib/dates', '@lib/pad']),
    );
    const def = evaluate(result.compiledJs);
    const out = { set: (_path: string, fields: unknown) => fields };
    const doc = def.map({ value: () => '20261222' }, { newDoc: () => out });
    expect(doc).toBe(out);
  });

  it('REQ-SCR-001 Q-226 fails at the import line and column when @lib/dates is missing', async () => {
    const diagnostics = await compileFails({ entry: { path: 'uses-lib.ts', source: usesLib } });
    expect(diagnostics).toEqual([
      {
        code: 'MAPPING_ERROR',
        message: expect.stringContaining('@lib/dates'),
        file: 'uses-lib.ts',
        ...positionOf(usesLib, "'@lib/dates'"),
      },
    ]);
  });

  it('REQ-SCR-001 reports a lib module that imports a missing lib module inside that module', async () => {
    const diagnostics = await compileFails({
      entry: { path: 'uses-lib.ts', source: usesLib },
      libModules: { '@lib/dates': libModules['@lib/dates'] },
    });
    expect(diagnostics).toEqual([
      expect.objectContaining({
        file: '@lib/dates',
        message: expect.stringContaining('@lib/pad'),
        ...positionOf(libModules['@lib/dates'], "'./pad'"),
      }),
    ]);
  });

  it('REQ-SCR-001 rejects a relative path from a lib module that leaves @lib/', async () => {
    const diagnostics = await compileFails({
      entry: { path: 'm.ts', source: "import { x } from '@lib/a';\nexport default x;\n" },
      libModules: { '@lib/a': "export { y as x } from '../../etc/passwd';\n" },
    });
    expect(diagnostics[0]).toMatchObject({ file: '@lib/a', line: 1 });
    expect(diagnostics[0]?.message).toContain('../../etc/passwd');
  });
});

describe('AC3 disallowed imports', () => {
  // [name, source, specifier, text at the reported position]
  const cases: Array<[string, string, string, string?]> = [
    ['a bare package', "import _ from 'lodash';\nexport default _;\n", 'lodash'],
    [
      'node:fs',
      "import { readFileSync } from 'node:fs';\nexport default readFileSync;\n",
      'node:fs',
    ],
    ['fs', "import * as fs from 'fs';\nexport default fs;\n", 'fs'],
    ['a relative path', "import { x } from './x';\nexport default x;\n", './x'],
    [
      'a URL',
      "import x from 'https://example.com/x.js';\nexport default x;\n",
      'https://example.com/x.js',
    ],
    ['a dynamic import', "export default async () => import('x');\n", 'x'],
    ['require', "export default () => require('x');\n", 'x', "require('x')"],
    ['an unused import', "import 'lodash';\nexport default 1;\n", 'lodash'],
    ['a re-export', "export * from 'node:child_process';\n", 'node:child_process'],
  ];

  for (const [name, source, specifier, at = `'${specifier}'`] of cases) {
    it(`REQ-SCR-001 rejects ${name} (${specifier}) with line and column`, async () => {
      const diagnostics = await compileFails({ entry: { path: 'm.ts', source } });
      expect(diagnostics).toEqual([
        {
          code: 'MAPPING_ERROR',
          message: expect.stringContaining(`"${specifier}"`),
          file: 'm.ts',
          ...positionOf(source, at),
        },
      ]);
    });
  }

  const freeRequires: Array<[string, string]> = [
    ['an optional call', "export default require?.('lodash');\n"],
    ['an alias', "const r = require;\nexport default r('fs');\n"],
    ['typeof', 'export default typeof require;\n'],
    ['require.resolve', "export default require.resolve('fs');\n"],
    ['a value in an array', 'const é = 1;\nexport default [é, require];\n'],
  ];

  for (const [name, source] of freeRequires) {
    it(`REQ-SCR-001 rejects a free require reference (${name}) with line and column`, async () => {
      const diagnostics = await compileFails({ entry: { path: 'm.ts', source } });
      expect(diagnostics).toEqual([
        {
          code: 'MAPPING_ERROR',
          message: expect.stringContaining('require'),
          file: 'm.ts',
          ...positionOf(source, 'require'),
        },
      ]);
    });
  }

  it('REQ-SCR-001 rejects a free require reference inside a lib module at its position', async () => {
    const lib = "export const load = () => require?.('fs');\n";
    const diagnostics = await compileFails({
      entry: { path: 'm.ts', source: "import { load } from '@lib/a';\nexport default load;\n" },
      libModules: { '@lib/a': lib },
    });
    expect(diagnostics).toEqual([
      expect.objectContaining({ file: '@lib/a', ...positionOf(lib, 'require') }),
    ]);
  });

  it('REQ-SCR-001 fails closed when the source spells the internal require marker', async () => {
    const source = 'export default "__spur_free_require__";\n';
    const [diagnostic] = await compileFails({ entry: { path: 'm.ts', source } });
    expect(diagnostic).toMatchObject({ code: 'MAPPING_ERROR', file: 'm.ts', line: 1 });
  });

  it('REQ-SCR-001 allows a local binding named require', async () => {
    const source = 'export default (require: (s: string) => string) => require("x");\n';
    await compileOk({ entry: { path: 'm.ts', source } });
  });

  it('REQ-SCR-001 counts columns in UTF-16 code units, not UTF-8 bytes', async () => {
    const source = "const é = 'ü'; import x from 'lodash';\nexport default [é, x];\n";
    const [diagnostic] = await compileFails({ entry: { path: 'm.ts', source } });
    expect(diagnostic).toMatchObject(positionOf(source, "'lodash'"));
  });

  it('REQ-SCR-001 rejects a non-literal dynamic import', async () => {
    const source = 'const n = String(1);\nexport const a = import(n);\n';
    const diagnostics = await compileFails({ entry: { path: 'm.ts', source } });
    expect(diagnostics).toEqual([expect.objectContaining(positionOf(source, 'import('))]);
  });

  it('REQ-SCR-001 rejects non-literal require calls, each at its position', async () => {
    const source =
      'const n = String(1);\nexport const a = require(n);\nexport const b = require(n + 1);\n';
    const diagnostics = await compileFails({ entry: { path: 'm.ts', source } });
    expect(diagnostics.map((d) => [d.line, d.column])).toEqual([
      [2, positionOf(source, 'require(').column],
      [3, positionOf(source, 'require(').column],
    ]);
    expect(diagnostics[0]?.message).toContain('require is not available');
  });

  it('REQ-SCR-001 rejects a sub-path of the SDK', async () => {
    const source = "import x from '@spur/mapping-sdk/internal';\nexport default x;\n";
    const [diagnostic] = await compileFails({ entry: { path: 'm.ts', source } });
    expect(diagnostic?.message).toContain('@spur/mapping-sdk/internal');
  });
});

describe('entry and lib modules stay separate', () => {
  it('REQ-SCR-001 Q-217 hashes exactly the entry source when lib modules are supplied', async () => {
    const result = await compileOk({ entry: { path: 'uses-lib.ts', source: usesLib }, libModules });
    expect(result.sourceHash).toBe(createHash('sha256').update(usesLib, 'utf8').digest('hex'));
  });

  it('REQ-SCR-001 an entry path equal to a libModules key is CONFIG_INVALID, not compiled', async () => {
    const input = {
      entry: { path: '@lib/a', source: 'export default "ENTRY";\n' },
      libModules: { '@lib/a': 'export default "LIB";\n' },
    };
    await expect(compileMapping(input)).rejects.toMatchObject({
      code: 'CONFIG_INVALID',
      message: expect.stringContaining('entry.path'),
    });
  });

  it('REQ-SEC-007 a colliding 2 MB entry cannot bypass the size limit', async () => {
    const input = {
      entry: { path: '@lib/a', source: `export default 1;\n//${'x'.repeat(2_000_000)}` },
      libModules: { '@lib/a': 'export default 2;\n' },
    };
    await expect(compileMapping(input)).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });

  it('REQ-SCR-001 an entry under an @lib/ path compiles its own source, not a lib module', async () => {
    const result = await compileOk({
      entry: {
        path: '@lib/main',
        source: "import b from '@lib/b';\nexport default ['ENTRY', b];\n",
      },
      libModules: { '@lib/b': 'export default "LIB";\n' },
    });
    expect(evaluate(result.compiledJs)).toEqual(['ENTRY', 'LIB']);
  });
});

describe('AC4 syntax errors', () => {
  it('REQ-SCR-001 REQ-SCR-008 returns a syntax error at the TypeScript file, line and column', async () => {
    const source = "import { defineMapping } from '@spur/mapping-sdk';\nconst x: number = ;\n";
    const result = await compileMapping({ entry: { path: 'bad.ts', source } });
    expect(result.ok).toBe(false);
    expect(result).not.toHaveProperty('compiledJs');
    if (result.ok) return;
    expect(result.diagnostics).toEqual([
      {
        code: 'MAPPING_ERROR',
        message: expect.any(String),
        file: 'bad.ts',
        ...positionOf(source, ';\n', source.indexOf('= ')),
      },
    ]);
  });

  it('REQ-SCR-008 reports a syntax error inside a lib module in that module', async () => {
    const result = await compileFails({
      entry: { path: 'm.ts', source: "import { a } from '@lib/a';\nexport default a;\n" },
      libModules: { '@lib/a': 'export const a = {;\n' },
    });
    expect(result[0]).toMatchObject({ file: '@lib/a', line: 1, column: 19 });
  });
});

describe('AC7 bundle ABI', () => {
  it('REQ-SCR-001 references the SDK only through the ABI global', async () => {
    const result = await compileOk({ entry: { path: 'orders-to-json.ts', source: orders } });
    expect(result.compiledJs).toContain(`globalThis.${SDK_BINDING_GLOBAL}`);
    expect(result.compiledJs).not.toMatch(/(?<![.\w])(require|import)\s*\(/);
    expect(result.compiledJs).not.toContain('Dynamic require');
  });

  it('REQ-SCR-001 yields the defineMapping argument with from, to and map under a stub binding', async () => {
    const result = await compileOk({ entry: { path: 'orders-to-json.ts', source: orders } });
    const def = evaluate(result.compiledJs);
    expect(def.from).toEqual({ editype: 'edifact', messageType: 'ORDERS_D96A' });
    expect(def.to).toEqual({ editype: 'json', messageType: 'acme_order_v1' });
    expect(typeof def.map).toBe('function');
  });
});

describe('AC8 determinism', () => {
  it('REQ-SCR-009 compiles the same input to byte-identical compiledJs and sourceMap', async () => {
    const input = { entry: { path: 'uses-lib.ts', source: usesLib }, libModules };
    const a = await compileOk(input);
    const b = await compileOk(structuredClone(input));
    expect(b.compiledJs).toBe(a.compiledJs);
    expect(b.sourceMap).toBe(a.sourceMap);
  });
});

describe('warnings', () => {
  it('REQ-SCR-001 passes esbuild warnings through with their source position', async () => {
    const source = 'export default typeof x === "undefinedd";\n';
    const result = await compileOk({ entry: { path: 'w.ts', source } });
    expect(result.warnings).toEqual([
      expect.objectContaining({ file: 'w.ts', line: 1, message: expect.any(String) }),
    ]);
  });
});
