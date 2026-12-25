#!/usr/bin/env node
// Usage: node tools/holdout-runner/src/cli/spur-holdout.ts run --scenarios <path> [--set A]
//   [--target local|aws] [--report <file>] [--concurrency <n>]
// Needs the compose stack (pnpm stack:up) and migrations, not a running `pnpm dev`: the runner
// hosts each scenario's API and worker itself (WP-314k). SPUR_DATABASE_URL (spur_app) and
// SPUR_RUNTIME=local, plus the adapter variables of the local stack and SPUR_AS2_STUB_DIR (default
// docker/as2-stub); see the README.
import { closeOnInterrupt, main } from '../cli.ts';
import { localTargetFromEnv } from '../local/env.ts';
import type { Target } from '../target.ts';

let target: Target | undefined;
closeOnInterrupt(
  process,
  async () => target?.close(),
  (code) => process.exit(code),
);

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  target: async (name, env) => {
    target = await localTargetFromEnv(name, env);
    return target;
  },
});
