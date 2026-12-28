import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { type GrammarSource, grammarSource, parseGrammar } from '@spur/grammar';
import type { MappingTestCase, MessageRef } from '@spur/script-runtime/test-bench';

// SPEC-Q-953: the fixtures are the WP-207 sample mapping folders (mapping, mapping.json, cases/),
// read in place and never changed.

const repo = (path: string) => fileURLToPath(new URL(`../../../${path}`, import.meta.url));

/** The four sample folders; the first three are the ones WP-710 AC1 asks for. */
export const SAMPLES = [
  'edifact-orders-to-json',
  'orders-skip-and-fail',
  'csv-orders-to-edifact',
  'x12-demo-to-xml',
] as const;

export const ALL_SAMPLE_GRAMMARS: GrammarSource = grammarSource(
  (
    JSON.parse(readFileSync(repo('packages/grammar-packs/samples/manifest.json'), 'utf8')) as {
      samples: Array<{ path: string; format: 'yaml' | 'json' }>;
    }
  ).samples.map((s) =>
    parseGrammar(readFileSync(repo(`packages/grammar-packs/samples/${s.path}`), 'utf8'), s.format),
  ),
);

export interface SampleFolder {
  source: string;
  from: MessageRef;
  to: MessageRef;
  cases: MappingTestCase[];
}

export function loadSample(name: string): SampleFolder {
  const dir = repo(`packages/test-fixtures/mappings/samples/${name}`);
  const ref = JSON.parse(readFileSync(join(dir, 'mapping.json'), 'utf8')) as {
    from: MessageRef;
    to: MessageRef;
  };
  const casesDir = join(dir, 'cases');
  const cases = readdirSync(casesDir)
    .sort()
    .map((id): MappingTestCase => {
      const files = readdirSync(join(casesDir, id));
      const pick = (prefix: string) => files.find((f) => f.startsWith(`${prefix}.`));
      const expected = pick('expected');
      const ctx = join(casesDir, id, 'ctx.json');
      return {
        id,
        name: id,
        input: readFileSync(join(casesDir, id, pick('input') as string)),
        expected: expected === undefined ? null : readFileSync(join(casesDir, id, expected)),
        ctxFixture: existsSync(ctx) ? JSON.parse(readFileSync(ctx, 'utf8')) : {},
      };
    });
  return { source: readFileSync(join(dir, 'mapping.ts'), 'utf8'), ...ref, cases };
}

export const readRepoFile = (path: string): string => readFileSync(repo(path), 'utf8');
