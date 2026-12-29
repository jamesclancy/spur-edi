import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDbClient, type DbClient } from '../src/client.ts';
import { createIdentityRepository } from '../src/identity.ts';
import { loadMigrations, migrateUp } from '../src/migrate.ts';
import { createMembersRepository } from '../src/repositories/members.ts';
import { connect, freshDatabase, sqlState, type TestDatabase, withClient } from './helpers.ts';

// CR-039 option A: a SECURITY DEFINER function refreshes a user's email and name; app_user
// stays read-only for spur_app otherwise (Q-004).
const MIGRATION = '0005_user_profile_refresh';
const A = '0194bbbb-0000-7000-8000-000000000001';
const B = '0194bbbb-0000-7000-8000-000000000002';
const C = '0194bbbb-0000-7000-8000-000000000003';

let db: TestDatabase;
let app: DbClient;

beforeAll(async () => {
  db = await freshDatabase();
  app = createDbClient(db.app);
});
afterAll(async () => {
  await app?.close();
});

describe('CR-039 REQ-SEC-013 migration 0005 spur_app_user_refresh_profile', () => {
  it('CR-039 WP-532 AC9 REQ-DB-007 the migration runs up from empty and again as a no-op', async () => {
    const all = loadMigrations();
    // Later migrations (0006, CR-089) run after it in the same up.
    expect(all.map((m) => m.id)).toContain(MIGRATION);
    await withClient(db.owner, async (owner) => {
      expect(await migrateUp(owner)).toEqual(all.map((m) => m.id));
      expect(await migrateUp(owner)).toEqual([]);
    });
  });

  it('CR-039 WP-532 AC9 Q-004 spur_app refreshes a profile through the function only', async () => {
    const identity = createIdentityRepository(app.db);
    const members = createMembersRepository(app.db);
    await identity.ensureUser({ id: A, oidcSubject: 'sub-a', email: '', name: '' });
    await identity.ensureUser({ id: B, oidcSubject: 'sub-b', email: 'b@x.test', name: 'B' });

    await members.refreshProfile('sub-a', 'Ada@X.test', 'Ada');
    const again = await identity.ensureUser({ id: C, oidcSubject: 'sub-a', email: 'z', name: 'z' });
    expect(again).toEqual({ id: A, oidcSubject: 'sub-a', email: 'Ada@X.test', name: 'Ada' });
    // Stored as given, matched in lower case (CR-039 open point 4).
    expect(await members.userIdsByEmail('ada@x.TEST')).toEqual([A]);

    // An unknown subject changes nothing and creates nothing.
    await members.refreshProfile('sub-nobody', 'n@x.test', 'N');
    expect(await members.userIdsByEmail('n@x.test')).toEqual([]);

    // Clearing an email: the user is no longer found, not even by ''.
    await members.refreshProfile('sub-b', '', 'B');
    expect(await members.userIdsByEmail('b@x.test')).toEqual([]);
    expect(await members.userIdsByEmail('')).toEqual([]);

    const client = await connect(db.app);
    try {
      expect(await sqlState(client.query("UPDATE app_user SET email = 'x@x.test'"))).toBe('42501');
      expect(
        await sqlState(
          client.query(
            "INSERT INTO app_user (id, oidc_subject, email, name) VALUES ($1, 's', '', '')",
            [C],
          ),
        ),
      ).toBe('42501');
    } finally {
      await client.end();
    }
  });

  it('CR-039 WP-532 AC9 the function is SECURITY DEFINER, pins search_path and is granted to spur_app only', async () => {
    await withClient(db.owner, async (owner) => {
      const { rows } = await owner.query<{
        definer: boolean;
        config: string[] | null;
        app: boolean;
        public_exec: boolean;
      }>(
        `SELECT p.prosecdef AS definer, p.proconfig AS config,
                has_function_privilege('spur_app', p.oid, 'EXECUTE') AS app,
                coalesce(p.proacl::text ~ '(^|[{,])=[a-zA-Z*]*X', true) AS public_exec
           FROM pg_proc p
          WHERE p.proname = 'spur_app_user_refresh_profile'`,
      );
      expect(rows).toEqual([
        {
          definer: true,
          config: ['search_path=pg_catalog, public'],
          app: true,
          public_exec: false,
        },
      ]);
    });
  });
});
