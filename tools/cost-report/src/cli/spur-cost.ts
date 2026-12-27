#!/usr/bin/env node
// Usage: node tools/cost-report/src/cli/spur-cost.ts daily --env <name> --date <YYYY-MM-DD>
// Build its dependencies first (`pnpm turbo run build --filter=@spur/cost-report^...`). WP-608c,
// NFR-10: run by a person with read credentials for the environment's account (Q-690).
import { setTimeout as sleep } from 'node:timers/promises';
import { createCostQueryClients, runAthenaQuery, sumMetric } from '@spur/adapters-aws/cost';
import { main } from '../cli.ts';
import { DOCUMENTS_METRIC } from '../query.ts';

process.exitCode = await main(process.argv.slice(2), {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  sources: (region) => {
    const { athena, cloudwatch } = createCostQueryClients(region);
    return {
      query: (query, where) =>
        runAthenaQuery(athena, { ...where, query, sleep: (ms: number) => sleep(ms) }),
      documentsParsed: (start, end) => sumMetric(cloudwatch, { ...DOCUMENTS_METRIC, start, end }),
    };
  },
});
