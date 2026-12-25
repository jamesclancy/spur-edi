#!/usr/bin/env node
// Usage: node tools/holdout-runner/src/cli/spur-holdout.ts run --scenarios <path> [--set A]
//   [--target local|aws] [--report <file>] [--concurrency <n>]
// Runs against `pnpm dev`: SPUR_HOLDOUT_API_URL (default http://localhost:4000/graphql) and
// SPUR_DATABASE_URL (spur_app), plus the worker variables of apps/worker (SPUR_RUNTIME=local):
// SPUR_AS2_STUB_DIR (default docker/as2-stub) and the S3 server's SPUR_S3_ENDPOINT and SPUR_AWS_*.
import { main } from '../cli.ts';
import { localTargetFromEnv } from '../local/env.ts';

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  target: localTargetFromEnv,
});
