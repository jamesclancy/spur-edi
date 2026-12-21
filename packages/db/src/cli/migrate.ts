// Usage: pnpm --filter @spur/db migrate up | status
// Runs as spur_owner (SPUR_DB_OWNER_URL, or the local stack settings).
import pg from 'pg';
import { parseDbConnectionConfig, toPoolConfig } from '../client.ts';
import { migrateUp, migrationStatus } from '../migrate.ts';
import { ownerConnectionFromEnv } from './env.ts';

const command = process.argv[2];
if (command !== 'up' && command !== 'status') {
  process.stderr.write('Usage: migrate up | status\n');
  process.exit(2);
}

const client = new pg.Client(toPoolConfig(parseDbConnectionConfig(ownerConnectionFromEnv())));
await client.connect();
try {
  if (command === 'up') {
    const applied = await migrateUp(client);
    process.stdout.write(
      applied.length === 0
        ? 'Up to date.\n'
        : `Applied:\n${applied.map((id) => `  ${id}\n`).join('')}`,
    );
  } else {
    for (const m of await migrationStatus(client)) {
      process.stdout.write(`${m.applied ? 'applied' : 'pending'}  ${m.id}\n`);
    }
  }
} finally {
  await client.end();
}
