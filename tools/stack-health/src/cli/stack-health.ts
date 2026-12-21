import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { z } from 'zod';
import { loadStackConfig } from '../config.ts';
import { formatResult, waitForAll } from '../runner.ts';
import { stackProbes } from '../stack.ts';

// Usage: stack-health [--timeout <seconds>] [--env-file <path>] [--only <service,...>]
const argsSchema = z.object({
  timeout: z.coerce.number().positive().default(120),
  'env-file': z.string().optional(),
  only: z.string().optional(),
});

const { values } = parseArgs({
  options: {
    timeout: { type: 'string' },
    'env-file': { type: 'string' },
    only: { type: 'string' },
  },
});
const args = argsSchema.parse(values);

const dockerDir = resolve(dirname(fileURLToPath(import.meta.url)), '../../../../docker');
const config = loadStackConfig({
  dockerDir,
  ...(args['env-file'] ? { envFile: resolve(args['env-file']) } : {}),
  env: process.env,
});

const only = args.only ? new Set(args.only.split(',').map((s) => s.trim())) : undefined;
// biome-ignore lint/plugin: the CLI entry point is the stack-health clock adapter (REQ-CON-006)
const systemClock = (): Date => new Date();
const probes = stackProbes(config, systemClock).filter((p) => !only || only.has(p.name));
if (only && probes.length !== only.size) {
  console.error(`unknown service in --only: ${args.only}`);
  process.exit(2);
}

const results = await waitForAll(probes, { timeoutMs: args.timeout * 1000 });
for (const result of results) console.log(formatResult(result));
const failed = results.filter((r) => !r.ok).map((r) => r.name);
if (failed.length > 0) {
  console.error(`unhealthy: ${failed.join(', ')}`);
  process.exit(1);
}
console.log(`all ${results.length} services healthy`);
// pg and fetch keep-alive sockets may hold the event loop open; the verdict is final.
process.exit(0);
