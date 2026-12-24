// Usage: pnpm dev runs it; alone, `node apps/worker/src/cli/dev-seed.ts` after
// `pnpm --filter @spur/db migrate` and `pnpm --filter @spur/db seed`.
// Seeds the demo route (WP-310) into tenant acme as spur_app (SPUR_DATABASE_URL) with the demo
// folders under SPUR_DEMO_DIR (default .data/demo), writes a sample file beside them and, under
// SPUR_RUNTIME=local, publishes acme's snapshot to the compose stack. Under memory the worker
// compiles its snapshot itself at start.
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { createLocalStackAdapters } from '@spur/adapters-aws';
import { publishTenantConfig } from '@spur/config-compiler';
import { createDbClient, DEMO_IDS, DEMO_SAMPLE_ORDERS, seedDemoRoute } from '@spur/db';
import { SpurError } from '@spur/domain';
import { demoRouteInput } from '../local/demo.ts';
import { stdoutLog } from '../stdout.ts';

const { SPUR_DATABASE_URL, SPUR_RUNTIME, SPUR_DEMO_DIR } = process.env;
if (SPUR_DATABASE_URL === undefined || SPUR_DATABASE_URL === '') {
  throw new SpurError('CONFIG_INVALID', 'Set SPUR_DATABASE_URL (spur_app) to seed the demo route');
}
const root = resolve(SPUR_DEMO_DIR ?? '.data/demo');
const input = await demoRouteInput(root);
const db = createDbClient({
  connectionString: SPUR_DATABASE_URL,
  applicationName: 'spur-dev-seed',
});
try {
  await seedDemoRoute(db.db, input);
  for (const folder of [input.inboundFolder, input.outboundFolder]) {
    await mkdir(folder, { recursive: true });
  }
  const sample = join(root, 'samples', 'orders.edi');
  await mkdir(join(root, 'samples'), { recursive: true });
  await writeFile(sample, DEMO_SAMPLE_ORDERS);
  if (SPUR_RUNTIME === 'local') {
    const stack = await createLocalStackAdapters(process.env, { logger: stdoutLog });
    try {
      const published = await publishTenantConfig(
        { db: db.db, snapshots: stack.configSnapshots, clock: stack.clock },
        DEMO_IDS.tenant,
      );
      stdoutLog.info('dev_seed.published', {
        tenantId: DEMO_IDS.tenant,
        version: published.version,
      });
    } finally {
      await stack.close();
    }
  }
  stdoutLog.info('dev_seed.done', {
    inbound: input.inboundFolder,
    outbound: input.outboundFolder,
    sample,
  });
} finally {
  await db.close();
}
