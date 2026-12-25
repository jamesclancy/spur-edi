import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { loadScenarios, SETS, type SetId, UsageError } from './manifest.ts';
import { scenarioRoot } from './paths.ts';
import { buildReport, formatReport } from './report.ts';
import { type RunOptions, runScenarios } from './runner.ts';
import type { Target } from './target.ts';

export const USAGE = `Usage: spur-holdout run --scenarios <path> [--set A|B|C|D] [--target local|aws]
                        [--report <file>] [--concurrency <n>]
  --scenarios    scenario root outside this repository (default: SPUR_HOLDOUT_DIR)
  --set          run one set (default: every set under sets/)
  --target       local (default, the compose stack) or aws (staging, Gate G6)
  --report       also write the report as JSON to this file
  --concurrency  scenarios at a time (default 1); each runs in its own tenant
Exit codes: 0 every chosen set meets its gate, 1 a set misses it, 2 usage error or invalid scenario.
`;

export type TargetName = 'local' | 'aws';

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  /** Builds the target; a UsageError when it cannot be configured. */
  target: (name: TargetName, env: Record<string, string | undefined>) => Promise<Target>;
  /** The checkout scenario paths must stay out of; default the runner's own. */
  checkout?: string;
  run?: RunOptions;
}

/** `spur-holdout`; resolves to the exit code (specs/holdout-format.md "Running", "Report"). */
export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  try {
    return await run(argv, deps);
  } catch (error) {
    if (error instanceof UsageError) {
      deps.err(`spur-holdout: ${error.message}\n`);
      return 2;
    }
    throw error;
  }
}

async function run(argv: readonly string[], deps: CliDeps): Promise<number> {
  let parsed: ReturnType<typeof parse>;
  try {
    parsed = parse(argv);
  } catch (error) {
    deps.err(`spur-holdout: ${(error as Error).message}\n${USAGE}`);
    return 2;
  }
  const { values, positionals } = parsed;
  if (values.help) {
    deps.out(USAGE);
    return 0;
  }
  if (positionals.length !== 1 || positionals[0] !== 'run') {
    deps.err(USAGE);
    return 2;
  }
  const path = values.scenarios ?? deps.env.SPUR_HOLDOUT_DIR;
  if (path === undefined || path === '') {
    throw new UsageError('Give --scenarios <path> or set SPUR_HOLDOUT_DIR');
  }
  if (values.set !== undefined && !(SETS as readonly string[]).includes(values.set)) {
    throw new UsageError('--set must be A, B, C or D');
  }
  const targetName = values.target ?? 'local';
  if (targetName !== 'local' && targetName !== 'aws') {
    throw new UsageError('--target must be local or aws');
  }
  const concurrency = Number(values.concurrency ?? '1');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new UsageError('--concurrency must be a whole number from 1 to 32');
  }
  const root = scenarioRoot(path, deps.checkout);
  const scenarios = await loadScenarios(root, values.set as SetId | undefined);

  const target = await deps.target(targetName, deps.env);
  let report: ReturnType<typeof buildReport>;
  try {
    const results = await runScenarios(target, scenarios, concurrency, deps.run);
    report = buildReport(results, targetName);
  } finally {
    await target.close();
    await deps.run?.console?.close();
  }
  deps.out(formatReport(report));
  if (values.report !== undefined) {
    try {
      await writeFile(values.report, `${JSON.stringify(report, null, 2)}\n`);
    } catch {
      throw new UsageError('The report file could not be written');
    }
  }
  return report.passed ? 0 : 1;
}

/**
 * Ctrl-C (WP-314k AC4): closes the target, which stops every scenario's worker and API and deletes
 * its queues, then exits with 130. A second Ctrl-C exits at once.
 */
export function closeOnInterrupt(
  signals: { once(event: 'SIGINT', listener: () => void): unknown },
  close: () => Promise<void>,
  exit: (code: number) => void,
): void {
  signals.once('SIGINT', () => {
    signals.once('SIGINT', () => exit(130));
    close()
      .catch(() => {})
      .finally(() => exit(130));
  });
}

function parse(argv: readonly string[]) {
  return parseArgs({
    args: [...argv],
    allowPositionals: true,
    strict: true,
    options: {
      scenarios: { type: 'string' },
      set: { type: 'string' },
      target: { type: 'string' },
      report: { type: 'string' },
      concurrency: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}
