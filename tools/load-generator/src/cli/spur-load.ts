#!/usr/bin/env node
// Usage: node tools/load-generator/src/cli/spur-load.ts --channel <folder|sftp|http|s3> [options]
// `pnpm load` runs this (WP-408). See src/cli.ts for options.
import { setTimeout as sleep } from 'node:timers/promises';
import { main } from '../cli.ts';

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  now: () => performance.now(),
  // biome-ignore lint/plugin: the CLI entry point is the load generator's wall clock, for S3 signing (REQ-CON-006)
  wallClock: () => new Date(),
  sleep: (ms) => sleep(ms),
});
