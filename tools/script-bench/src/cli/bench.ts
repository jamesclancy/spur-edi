// `pnpm bench:scripts`: runs the script benchmark and writes the JSON and the Markdown report, by
// default to docs/benchmarks/scripts.json and docs/benchmarks/scripts.md (WP-207). Options:
// --out-dir, --seed, --lines, --warmup, --iterations, --memory-cap-mib.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { renderReport } from '../report.ts';
import { runBenchmark } from '../runner.ts';
import { benchConfigSchema } from '../schema.ts';

const { values } = parseArgs({
  options: {
    'out-dir': { type: 'string', default: 'docs/benchmarks' },
    seed: { type: 'string' },
    lines: { type: 'string' },
    warmup: { type: 'string' },
    iterations: { type: 'string' },
    'memory-cap-mib': { type: 'string' },
  },
});

const number = (text: string | undefined) => (text === undefined ? undefined : Number(text));
const options = Object.fromEntries(
  Object.entries({
    seed: number(values.seed),
    lines: number(values.lines),
    warmup: number(values.warmup),
    iterations: number(values.iterations),
    memoryCapMiB: number(values['memory-cap-mib']),
  }).filter(([, v]) => v !== undefined),
);
const result = await runBenchmark(benchConfigSchema.parse(options));
const dir = resolve(values['out-dir']);
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'scripts.json'), `${JSON.stringify(result, null, 2)}\n`);
writeFileSync(join(dir, 'scripts.md'), renderReport(result));
process.stderr.write(
  `Wrote ${join(dir, 'scripts.md')} (REQ-SCR-014 met: ${result.budget.met ? 'yes' : 'no'}; G2 evidence: ${result.g2.evidence ? 'yes' : 'no'})\n`,
);
