import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type GrammarSource, grammarSource, parseGrammar } from '@spur/grammar';
import type { ScriptRuntime, ScriptSession } from '@spur/ports';
import { createQuickJsRuntime } from '../../src/index.ts';
import type {
  MappingTestCase,
  MessageRef,
  RunMappingTestsOptions,
} from '../../src/test-bench/index.ts';

const root = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

/** The sample grammars the test plan names: `edifact/ORDERS_D96A` and `json/acme_order_v1`. */
export const SAMPLE_GRAMMARS: GrammarSource = grammarSource([
  parseGrammar(
    readFileSync(root('grammar-packs/samples/edifact/ORDERS_D96A.sample.yaml'), 'utf8'),
    'yaml',
  ),
  parseGrammar(
    readFileSync(root('grammar-packs/samples/json/acme_order_v1.sample.json'), 'utf8'),
    'json',
  ),
]);

/** Every sample grammar of @spur/grammar-packs (its manifest), for the WP-207 sample mappings. */
export const ALL_SAMPLE_GRAMMARS: GrammarSource = grammarSource(
  (
    JSON.parse(readFileSync(root('grammar-packs/samples/manifest.json'), 'utf8')) as {
      samples: Array<{ path: string; format: 'yaml' | 'json' }>;
    }
  ).samples.map((s) =>
    parseGrammar(readFileSync(root(`grammar-packs/samples/${s.path}`), 'utf8'), s.format),
  ),
);

export const ORDERS: MessageRef = { editype: 'edifact', messageType: 'ORDERS_D96A' };
export const ACME: MessageRef = { editype: 'json', messageType: 'acme_order_v1' };

/** The ORDERS golden input (PO-7001, two lines). */
export const ORDERS_INPUT = readFileSync(root('test-fixtures/edifact/orders-default/input.edi'));
export const THREE_ORDERS_INPUT = readFileSync(
  root('test-fixtures/edifact/three-orders/input.edi'),
);

export const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);

/** A folder under packages/test-fixtures/mappings/. */
export const mappingFolder = (name: string) => root(`test-fixtures/mappings/${name}`);

/** Reads a fixture folder (Q-227 layout) into test bench options, cases sorted by name. */
export function loadFolder(
  name: string,
): Pick<RunMappingTestsOptions, 'mapping' | 'cases'> & { dir: string } {
  const dir = mappingFolder(name);
  const ref = JSON.parse(readFileSync(join(dir, 'mapping.json'), 'utf8')) as {
    from: MessageRef;
    to: MessageRef;
  };
  const casesDir = join(dir, 'cases');
  const cases: MappingTestCase[] = readdirSync(casesDir)
    .sort()
    .map((caseName) => {
      const files = readdirSync(join(casesDir, caseName));
      const pick = (prefix: string) => files.find((f) => f.startsWith(`${prefix}.`));
      const input = pick('input') as string;
      const expected = pick('expected');
      const ctx = join(casesDir, caseName, 'ctx.json');
      return {
        id: caseName,
        name: caseName,
        input: readFileSync(join(casesDir, caseName, input)),
        expected: expected === undefined ? null : readFileSync(join(casesDir, caseName, expected)),
        ctxFixture: existsSync(ctx) ? JSON.parse(readFileSync(ctx, 'utf8')) : {},
      };
    });
  return {
    dir,
    mapping: { source: readFileSync(join(dir, 'mapping.ts'), 'utf8'), ...ref },
    cases,
  };
}

/**
 * A runtime whose sessions are counted, over the real QuickJS runtime: the bench opens one
 * session per report.
 */
export function countingRuntime(): ScriptRuntime & { opened: number; closed: number } {
  const inner = createQuickJsRuntime();
  const runtime = {
    opened: 0,
    closed: 0,
    async open(limits: Parameters<ScriptRuntime['open']>[0]): Promise<ScriptSession> {
      runtime.opened += 1;
      const session = await inner.open(limits);
      return {
        run: (bundle, input, host) => session.run(bundle, input, host),
        close: async () => {
          runtime.closed += 1;
          await session.close();
        },
      };
    },
  };
  return runtime;
}

/** A mapping module from a `map` body, ORDERS to acme_order_v1. */
export const mappingSource = (body: string, imports = ''): string =>
  `import { defineMapping } from '@spur/mapping-sdk';
${imports}
export default defineMapping({
  from: { editype: 'edifact', messageType: 'ORDERS_D96A' },
  to: { editype: 'json', messageType: 'acme_order_v1' },
  map(inn, ctx) {
${body}
  },
});
`;
