import { writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { type AwsTargetConfig, loadTargetConfig } from './aws/config.ts';
import { cannotRun, refuseHostedMcp } from './capabilities.ts';
import { loadScenarios, SETS, type SetId, UsageError } from './manifest.ts';
import { scenarioRoot } from './paths.ts';
import { buildReport, formatReport } from './report.ts';
import { channelsOf, type RunOptions, runScenarios } from './runner.ts';
import type { Target } from './target.ts';

export const USAGE = `Usage: spur-holdout run --scenarios <path> [--set A|B|C|D|E] [--target local|aws]
                        [--target-config <file>] [--report <file>] [--concurrency <n>]
       spur-holdout check --scenarios <path> [--set A|B|C|D|E] [--target local|aws]
                          [--target-config <file>]
  run              run the scenarios and print the report
  check            list, without running anything, each scenario the target cannot run and why
  --scenarios      scenario root outside this repository (default: SPUR_HOLDOUT_DIR)
  --set            run one set (default: every set under sets/)
  --target         local (default, the compose stack) or aws (staging, Gate G6)
  --target-config  YAML or JSON file of the aws target: API URL, migrate function, runner
                   email and twins; secrets only as { env } or { file } references
                   (required with --target aws)
  --report         also write the report as JSON to this file
  --concurrency    scenarios at a time (default 1); each runs in its own tenant
Exit codes: 0 every chosen set meets its gate (check: every scenario can run), 1 a set misses it
(check: a scenario cannot run), 2 usage error or invalid scenario.
`;

export type TargetName = 'local' | 'aws';

export interface CliDeps {
  env: Record<string, string | undefined>;
  out: (text: string) => void;
  err: (text: string) => void;
  /**
   * Builds the target; a UsageError when it cannot be configured. `config` is the checked
   * `--target-config` of `--target aws` (WP-608d).
   */
  target: (
    name: TargetName,
    env: Record<string, string | undefined>,
    config?: AwsTargetConfig,
  ) => Promise<Target>;
  /** The checkout scenario paths must stay out of; default the runner's own. */
  checkout?: string;
  run?: RunOptions;
}

/** `spur-holdout`; resolves to the exit code (specs/holdout-format.md "Running", "Report"). */
export async function main(argv: readonly string[], deps: CliDeps): Promise<number> {
  // WP-608f deliverable 6: everything printed or written passes the target's scrubber.
  const scrubbed: { target?: Target } = {};
  const scrub = (text: string) => scrubbed.target?.scrub?.(text) ?? text;
  const safeDeps: CliDeps = {
    ...deps,
    out: (text) => deps.out(scrub(text)),
    err: (text) => deps.err(scrub(text)),
    target: async (...args) => {
      scrubbed.target = await deps.target(...args);
      return scrubbed.target;
    },
  };
  try {
    return await run(argv, safeDeps, scrub);
  } catch (error) {
    if (error instanceof UsageError) {
      safeDeps.err(`spur-holdout: ${error.message}\n`);
      return 2;
    }
    // Node prints an escaping error with its stack: scrub both first (WP-608f review).
    if (error instanceof Error) {
      error.message = scrub(error.message);
      if (error.stack !== undefined) error.stack = scrub(error.stack);
    }
    throw error;
  }
}

async function run(
  argv: readonly string[],
  deps: CliDeps,
  scrub: (text: string) => string,
): Promise<number> {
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
  const command = positionals[0];
  if (positionals.length !== 1 || (command !== 'run' && command !== 'check')) {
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
  // WP-608d AC4: the aws target is configured by its file only.
  if (targetName === 'aws' && values['target-config'] === undefined) {
    throw new UsageError('--target aws needs --target-config <file>');
  }
  if (targetName === 'local' && values['target-config'] !== undefined) {
    throw new UsageError('--target-config applies to --target aws only');
  }
  const concurrency = Number(values.concurrency ?? '1');
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new UsageError('--concurrency must be a whole number from 1 to 32');
  }
  const root = scenarioRoot(path, deps.checkout);
  const config =
    values['target-config'] === undefined
      ? undefined
      : await loadTargetConfig(values['target-config'], deps.env);
  const scenarios = await loadScenarios(root, values.set as SetId | undefined);
  if (command === 'check' && (values.report !== undefined || values.concurrency !== undefined)) {
    throw new UsageError('--report and --concurrency apply to run only');
  }
  const target = await deps.target(targetName, deps.env, config);
  try {
    // WP-837b AC4: refused at load, before any scenario runs.
    refuseHostedMcp(scenarios, { kind: targetName, profile: target.profile });
  } catch (error) {
    await target.close();
    throw error;
  }
  if (command === 'check') return check(scenarios, targetName, target, deps);

  let report: ReturnType<typeof buildReport>;
  try {
    // Q-867 point 3: console journeys need the local target's own API instance.
    const options = targetName === 'aws' ? { ...deps.run, console: undefined } : deps.run;
    const results = await runScenarios(target, scenarios, concurrency, options);
    report = buildReport(results, targetName);
  } finally {
    await target.close();
    await deps.run?.console?.close();
  }
  deps.out(formatReport(report));
  if (values.report !== undefined) {
    try {
      await writeFile(values.report, scrub(`${JSON.stringify(report, null, 2)}\n`));
    } catch {
      throw new UsageError('The report file could not be written');
    }
  }
  return report.passed ? 0 : 1;
}

/**
 * `spur-holdout check` (WP-608f deliverable 8, CR-065 section 4): one line per scenario the target
 * cannot run, `<set>/<name>: <reason>[; <reason>]`, then a count line; nothing is opened, so no
 * network call, AWS call or tenant. The reasons are those `run` fails the setup with (Q-885).
 */
async function check(
  scenarios: Awaited<ReturnType<typeof loadScenarios>>,
  kind: TargetName,
  target: Target,
  deps: CliDeps,
): Promise<number> {
  let failing = 0;
  try {
    for (const scenario of scenarios) {
      const named = channelsOf(scenario).channels;
      const profile = { kind, profile: target.profile };
      const reasons = await cannotRun(scenario, named, profile, deps.run?.features);
      if (reasons.length === 0) continue;
      failing++;
      deps.out(`${scenario.set}/${scenario.name}: ${reasons.join('; ')}\n`);
    }
  } finally {
    await target.close();
  }
  deps.out(`${failing} of ${scenarios.length} scenarios cannot run on target ${kind}\n`);
  return failing === 0 ? 0 : 1;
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
      'target-config': { type: 'string' },
      report: { type: 'string' },
      concurrency: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
}
