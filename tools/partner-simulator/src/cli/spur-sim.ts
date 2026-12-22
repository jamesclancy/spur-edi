#!/usr/bin/env node
// Usage: node tools/partner-simulator/src/cli/spur-sim.ts <run|serve|fixtures|list> [options]
// `pnpm sim` runs `run`; the compose service runs `serve` (WP-408). See src/cli.ts for options.
import { main } from '../cli.ts';

const stopped = new Promise<void>((resolve) => {
  process.once('SIGTERM', () => resolve());
  process.once('SIGINT', () => resolve());
});

process.exitCode = await main(process.argv.slice(2), {
  env: process.env,
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  fetch: (...args) => fetch(...args),
  stopped,
});
// Pending signal listeners must not keep a finished command alive.
process.exit();
