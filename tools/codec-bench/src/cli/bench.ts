// `pnpm bench:codecs`: runs the full codec benchmark and writes the JSON and the Markdown report,
// by default to docs/benchmarks/codecs.json and docs/benchmarks/codecs.md (WP-113). Options:
// --out-dir, --seed, --bytes, --memory-run-bytes, --iterations, --codecs a,b, --operations a,b.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { edifactGrammarSource } from '../grammars.ts';
import { renderReport } from '../report.ts';
import { runBenchmark } from '../runner.ts';
import { benchConfigSchema } from '../schema.ts';

const { values } = parseArgs({
  options: {
    'out-dir': { type: 'string', default: 'docs/benchmarks' },
    seed: { type: 'string' },
    bytes: { type: 'string' },
    'memory-run-bytes': { type: 'string' },
    iterations: { type: 'string' },
    codecs: { type: 'string' },
    operations: { type: 'string' },
  },
});

const number = (text: string | undefined) => (text === undefined ? undefined : Number(text));
const list = (text: string | undefined) => text?.split(',').map((s) => s.trim());
const options = Object.fromEntries(
  Object.entries({
    seed: number(values.seed),
    bytes: number(values.bytes),
    memoryRunBytes: number(values['memory-run-bytes']),
    iterations: number(values.iterations),
    codecs: list(values.codecs),
    operations: list(values.operations),
  }).filter(([, v]) => v !== undefined),
);
const config = benchConfigSchema.parse(options);
const edifact = edifactGrammarSource();
process.stderr.write(
  edifact.kind === 'generated'
    ? `EDIFACT grammar: generated D.96A ORDERS from ${edifact.file}\n`
    : 'EDIFACT grammar: the invented bench_orders_v1; no generated D.96A pack was found ' +
        '(Q-1095: generate one with tools/edifact-importer for numbers on the real structure)\n',
);
const result = runBenchmark(config, { log: (line) => process.stderr.write(`${line}\n`) });
const dir = resolve(values['out-dir']);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'codecs.json'), `${JSON.stringify(result, null, 2)}\n`);
writeFileSync(join(dir, 'codecs.md'), renderReport(result));
process.stderr.write(
  `Wrote ${join(dir, 'codecs.md')} (G1 evidence: ${result.g1.evidence ? 'yes' : 'no'})\n`,
);
