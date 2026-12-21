// Usage: pnpm --filter @spur/config-compiler run publish -- --tenant <slug | tenant id>
// Local use only. Compiles one tenant's configuration and publishes a snapshot into the folder
// blob store (SPUR_BLOB_DIR, default .data/blobs), recording it in config_snapshot.
//
// Database: SPUR_DB_URL, a postgres:// URL (validated by @spur/db). Tenant: a seed slug
// (acme, globex) or a tenant UUID; the `tenant` table is under RLS, so other slugs cannot be
// looked up without the tenant id.
//
// The config pointer lives in a memory tracking store started from the newest config_snapshot
// row, because the local DynamoDB tracking adapter is wired in WP-313.
import { parseArgs } from 'node:util';
import {
  createMemoryTrackingStore,
  FolderBlobStore,
  parseAdapterEnv,
  SystemClock,
} from '@spur/adapters-local';
import { createDbClient, parseTenantId, SEED_IDS, withTenant } from '@spur/db';
import { configSnapshot } from '@spur/db/schema';
import { SpurError } from '@spur/domain';
import { desc, eq } from 'drizzle-orm';
import { publishTenantConfig } from '../publish.ts';
import { BlobConfigSnapshots } from '../snapshots.ts';

// pnpm passes the `--` separator through to the script.
const { values } = parseArgs({
  args: process.argv.slice(2).filter((arg) => arg !== '--'),
  options: { tenant: { type: 'string' } },
  strict: true,
});
const tenant = values.tenant;
if (tenant === undefined) {
  throw new SpurError('CONFIG_INVALID', 'Pass --tenant <slug | tenant id>');
}
const seedTenants: Record<string, string> = SEED_IDS.tenants;
const tenantId = parseTenantId(seedTenants[tenant] ?? tenant);

const env = parseAdapterEnv(process.env);
const clock = new SystemClock();
const client = createDbClient({ connectionString: process.env.SPUR_DB_URL ?? '' });
try {
  const tracking = createMemoryTrackingStore({ clock });
  const [latest] = await withTenant(client.db, tenantId, (tx) =>
    tx
      .select()
      .from(configSnapshot)
      .where(eq(configSnapshot.tenantId, tenantId))
      .orderBy(desc(configSnapshot.version))
      .limit(1),
  );
  if (latest !== undefined) {
    await tracking.setConfigPointer(
      tenantId,
      { version: latest.version, blobKey: latest.blobKey },
      null,
    );
  }
  const snapshots = new BlobConfigSnapshots({
    blobs: new FolderBlobStore({ root: env.SPUR_BLOB_DIR, clock }),
    tracking,
  });
  const published = await publishTenantConfig({ db: client.db, snapshots, clock }, tenantId);
  process.stdout.write(`${JSON.stringify({ tenantId, ...published })}\n`);
} finally {
  await client.close();
}
