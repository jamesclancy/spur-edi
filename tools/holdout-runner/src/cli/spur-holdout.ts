#!/usr/bin/env node
// Usage: node tools/holdout-runner/src/cli/spur-holdout.ts run --scenarios <path> [--set A]
//   [--target local|aws] [--target-config <file>] [--report <file>] [--concurrency <n>]
// --target aws (WP-608d) runs against staging with the target config and the operator's own AWS
// credentials (the default chain); see the README.
// Needs the compose stack (pnpm stack:up) and migrations, not a running `pnpm dev`: the runner
// hosts each scenario's API and worker itself (WP-314k). SPUR_DATABASE_URL (spur_app) and
// SPUR_RUNTIME=local, plus the adapter variables of the local stack and SPUR_AS2_STUB_DIR (default
// docker/as2-stub); see the README.
import { awsTargetFromConfig } from '../aws/target.ts';
import { closeOnInterrupt, main } from '../cli.ts';
import { consoleRunner } from '../console/index.ts';
import { localTargetFromEnv } from '../local/env.ts';
import type { Target } from '../target.ts';

let target: Target | undefined;
// WP-314m: one browser for the run's console journeys, started at the first journey.
const journeys = consoleRunner({ env: process.env });
closeOnInterrupt(
  process,
  async () => {
    // Console servers first: they call the scenarios' APIs, which the target stops.
    await journeys.close();
    await target?.close();
  },
  (code) => process.exit(code),
);

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  run: { console: journeys },
  target: async (name, env, config) => {
    target =
      name === 'aws' && config !== undefined
        ? await awsTargetFromConfig(config, env)
        : await localTargetFromEnv(name, env);
    return target;
  },
});
