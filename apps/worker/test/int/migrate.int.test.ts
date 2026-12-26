import { openSearchTransport } from '@spur/adapters-aws';
import { loadMigrations } from '@spur/db';
import { INDEX_TEMPLATE_NAME, ISM_POLICY_ID } from '@spur/search';
import { describe, expect, inject, it } from 'vitest';
// The containers' endpoints and PostgreSQL, provided by the global setups (vitest.int.config.ts).
import type {} from '../../../../packages/adapters-aws/test/global-setup.ts';
import type {} from '../../../../packages/db/test/global-setup.ts';
import { freshDatabase, withClient } from '../../../../packages/db/test/helpers.ts';
import {
  createMigrateHandler,
  type MigrateHandlerOptions,
  openMigrateConnection,
} from '../../src/lambda/migrate.ts';

// WP-606 AC2: the migrate handler on the Testcontainers PostgreSQL and OpenSearch of the compose
// images. The containers have no TLS, so the test's `connect` drops the URL's TLS settings; the
// rest is the handler's own path: owner secret, spur_app password, migrations, search bootstrap.

const OWNER_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/owner-AbCdEf';
const APP_ARN = 'arn:aws:secretsmanager:us-east-1:111111111111:secret:spur/test/db/app-AbCdEf';

async function setup() {
  const server = inject('pg');
  const db = await freshDatabase();
  // Aurora's master user (spur_owner there) may create roles and administers the spur_app it
  // creates; the local init script's spur_owner may not, so the superuser grants the same here.
  await withClient(
    {
      host: server.host,
      port: server.port,
      database: 'postgres',
      user: 'postgres',
      password: server.superuserPassword,
    },
    async (admin) => {
      await admin.query('ALTER ROLE spur_owner CREATEROLE');
      await admin.query('GRANT spur_app TO spur_owner WITH ADMIN OPTION, INHERIT FALSE, SET FALSE');
    },
  );
  const secret = (username: string, password: string) =>
    JSON.stringify({ username, password, port: server.port, dbname: db.name });
  const secrets = {
    send: async (command: { input: { SecretId: string } }) => ({
      SecretString:
        command.input.SecretId === OWNER_ARN
          ? secret('spur_owner', server.ownerPassword)
          : // The run's own spur_app password: set again, so the other tests keep logging in.
            secret('spur_app', server.appPassword),
    }),
  } as unknown as NonNullable<MigrateHandlerOptions['secrets']>;
  const handler = createMigrateHandler(
    {
      SPUR_RUNTIME: 'aws',
      SPUR_AWS_REGION: 'us-east-1',
      SPUR_OPENSEARCH_URL: 'https://search.spur.invalid',
      SPUR_DATABASE_OWNER_SECRET_ARN: OWNER_ARN,
      SPUR_DATABASE_APP_SECRET_ARN: APP_ARN,
      SPUR_DATABASE_HOST: server.host,
    },
    {
      secrets,
      connect: ({ connectionString }) =>
        openMigrateConnection({ connectionString: connectionString.split('?')[0] ?? '' }),
      transport: openSearchTransport(inject('opensearchUrl')),
      // A fresh container creates the ISM policy index on the first write, which can be slow.
      search: { replicas: 0, policyTimeoutMs: 60_000 },
      logger: { info: () => undefined, warn: () => undefined, error: () => undefined },
    },
  );
  return { db, handler };
}

describe('migrate Lambda on PostgreSQL and OpenSearch (WP-606 AC2)', () => {
  it('REQ-DB-007 AC2 migrates an empty database, bootstraps the index, and a second invocation is a no-op', async () => {
    const { db, handler } = await setup();
    const all = loadMigrations().map((m) => m.id);

    const first = await handler({ command: 'migrate' });
    expect(first.applied).toEqual(all);
    expect(first.search).toEqual({ indexTemplate: INDEX_TEMPLATE_NAME, ismPolicy: ISM_POLICY_ID });

    const second = await handler({ command: 'migrate' });
    expect(second.applied).toEqual([]);

    // Applied once each, as spur_owner.
    const rows = await withClient(db.owner, async (c) => {
      const { rows } = await c.query<{ id: string }>(
        'SELECT id FROM spur_meta.migration ORDER BY id',
      );
      return rows.map((r) => r.id);
    });
    expect(rows).toEqual([...all].sort());

    // spur_app logs in with the secret's password and cannot bypass row-level security.
    const flags = await withClient(db.app, async (c) => {
      const { rows } = await c.query<{ rolbypassrls: boolean; rolsuper: boolean }>(
        "SELECT rolbypassrls, rolsuper FROM pg_roles WHERE rolname = 'spur_app'",
      );
      return rows[0];
    });
    expect(flags).toEqual({ rolbypassrls: false, rolsuper: false });

    // The template and the policy are installed.
    const search = openSearchTransport(inject('opensearchUrl'));
    for (const path of [
      `/_index_template/${INDEX_TEMPLATE_NAME}`,
      `/_plugins/_ism/policies/${ISM_POLICY_ID}`,
    ]) {
      const { statusCode } = await search.request({ method: 'GET', path }, { ignore: [404] });
      expect({ path, statusCode }).toEqual({ path, statusCode: 200 });
    }
  });
});
