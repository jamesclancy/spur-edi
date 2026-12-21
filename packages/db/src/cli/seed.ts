// Usage: pnpm --filter @spur/db seed
// Seeds a migrated local database with development data (Q-005), as spur_owner.
import { createDbClient } from '../client.ts';
import { seed } from '../seed.ts';
import { ownerConnectionFromEnv } from './env.ts';

const client = createDbClient(ownerConnectionFromEnv());
try {
  await seed(client.db);
  process.stdout.write('Seeded tenants acme and globex.\n');
} finally {
  await client.close();
}
