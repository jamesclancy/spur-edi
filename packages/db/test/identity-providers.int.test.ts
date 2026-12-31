import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { afterAll, describe, expect, it } from 'vitest';
import { tenant } from '../schema/index.ts';
import { createDbClient, type DbClient } from '../src/client.ts';
import {
  createIdentityProvidersRepository,
  providersForReconcile,
} from '../src/repositories/identity-providers.ts';
import { withTenant } from '../src/tenant.ts';
import { migratedDatabase, withClient } from './helpers.ts';

// WP-809 (CR-091, REQ-SEC-016): the identity provider repository and sign-in discovery, as
// spur_app under row-level security on a migrated Testcontainers PostgreSQL.

const db = await migratedDatabase();
const owner: DbClient = createDbClient(db.owner);
const app: DbClient = createDbClient({ ...db.app, max: 4 });
const repo = createIdentityProvidersRepository(app.db);
const NOW = new Date('2026-12-30T10:00:00Z');

afterAll(async () => {
  await app.close();
  await owner.close();
});

async function tenantWithProvider(enabled = true) {
  const tenantId = randomUUID();
  await withTenant(owner.db, tenantId, (tx) =>
    tx.insert(tenant).values({
      id: tenantId,
      slug: `t-${tenantId.slice(0, 8)}`,
      name: 'SSO Co',
      settings: {},
      createdAt: NOW,
    }),
  );
  const name = `spur-${tenantId.replace(/-/g, '').slice(0, 27)}`;
  await withTenant(app.db, tenantId, async (tx) => {
    await repo.upsertProvider(tx, { tenantId, name, type: 'oidc', now: NOW });
    if (enabled) await repo.setEnabled(tx, true, NOW);
  });
  return { tenantId, name };
}

const claim = (tenantId: string, domain: string) =>
  withTenant(app.db, tenantId, (tx) =>
    repo.claimDomain(tx, { tenantId, domain, txtToken: `tok-${tenantId}`, now: NOW }),
  );
const verify = (tenantId: string, domain: string) =>
  withTenant(app.db, tenantId, (tx) => repo.markVerified(tx, domain, NOW));

describe('WP-809 identity provider repository', () => {
  it('WP-809 AC3 REQ-SEC-016 a domain verified by tenant A cannot be verified by tenant B', async () => {
    const domain = `${randomUUID().slice(0, 8)}.example`;
    const a = await tenantWithProvider();
    const b = await tenantWithProvider();
    await claim(a.tenantId, domain);
    // An unverified claim by A does not block B's claim, nor B's verification.
    expect((await claim(b.tenantId, domain)).txtToken).toBe(`tok-${b.tenantId}`);
    expect((await verify(b.tenantId, domain))?.verifiedAt).toEqual(NOW);
    const error: unknown = await verify(a.tenantId, domain).catch((e: unknown) => e);
    expect((error as { cause?: { code?: string } }).cause?.code).toBe('23505');
    // Claiming again returns the existing claim unchanged.
    expect((await claim(b.tenantId, domain)).verifiedAt).toEqual(NOW);
  });

  it('WP-809 AC4 REQ-SEC-016 discovery answers only a verified domain whose provider is enabled', async () => {
    const on = await tenantWithProvider(true);
    const off = await tenantWithProvider(false);
    const [verified, unverified, disabled] = ['v', 'u', 'd'].map(
      (p) => `${p}-${randomUUID().slice(0, 8)}.example`,
    ) as [string, string, string];
    await claim(on.tenantId, verified);
    await verify(on.tenantId, verified);
    await claim(on.tenantId, unverified);
    await claim(off.tenantId, disabled);
    await verify(off.tenantId, disabled);
    expect(await repo.providerForDomain(verified)).toBe(on.name);
    expect(await repo.providerForDomain(unverified)).toBeNull();
    expect(await repo.providerForDomain(disabled)).toBeNull();
    expect(await repo.providerForDomain('nobody.example')).toBeNull();
    expect(await repo.providerForDomain('')).toBeNull();
  });

  it('WP-809 AC5 REQ-SEC-001 another tenant sees neither the provider nor its domains', async () => {
    const a = await tenantWithProvider();
    const b = await tenantWithProvider();
    await claim(a.tenantId, `x-${randomUUID().slice(0, 8)}.example`);
    await withTenant(app.db, b.tenantId, async (tx) => {
      expect((await repo.provider(tx))?.name).toBe(b.name);
      expect(await repo.domains(tx)).toEqual([]);
    });
  });

  it('WP-809 REQ-SEC-016 upsert keeps enabled; delete removes the provider and its domains', async () => {
    const a = await tenantWithProvider(true);
    await claim(a.tenantId, `y-${randomUUID().slice(0, 8)}.example`);
    await withTenant(app.db, a.tenantId, async (tx) => {
      const row = await repo.upsertProvider(tx, {
        tenantId: a.tenantId,
        name: a.name,
        type: 'saml',
        now: NOW,
      });
      expect(row).toMatchObject({ type: 'saml', enabled: true });
      expect((await repo.lockProvider(tx))?.type).toBe('saml');
      await repo.deleteProvider(tx);
      expect(await repo.provider(tx)).toBeNull();
      expect(await repo.domains(tx)).toEqual([]);
      expect(await repo.setEnabled(tx, true, NOW)).toBeNull();
    });
  });
});

describe('WP-810b listing function for the reconcile', () => {
  it('WP-810b AC8 REQ-SEC-016 returns every tenant row despite RLS, names and flags only', async () => {
    const on = await tenantWithProvider(true);
    const off = await tenantWithProvider(false);
    // Outside any tenant, spur_app sees no provider row through the table itself.
    const direct = await app.db.execute(sql`SELECT name FROM tenant_identity_provider`);
    expect(direct.rows).toEqual([]);
    const rows = await app.db.transaction((tx) => providersForReconcile(tx));
    expect(rows).toContainEqual({ name: on.name, enabled: true });
    expect(rows).toContainEqual({ name: off.name, enabled: false });
    for (const row of rows) expect(Object.keys(row).sort()).toEqual(['enabled', 'name']);
    expect(rows.map((r) => r.name)).toEqual([...rows.map((r) => r.name)].sort());
    // Bound to one tenant it still lists every tenant's provider.
    const bound = await withTenant(app.db, on.tenantId, (tx) => providersForReconcile(tx));
    expect(bound).toContainEqual({ name: off.name, enabled: false });
    // The setting the function turns on does not outlive the call.
    const after = await app.db.transaction(async (tx) => {
      await providersForReconcile(tx);
      return tx.execute(sql`SELECT spur_reconcile_identity_providers() AS on`);
    });
    expect(after.rows).toEqual([{ on: false }]);
  });

  it('WP-810b AC8 REQ-SEC-011 definer, pinned search_path, executable by spur_app and not PUBLIC', async () => {
    await withClient(db.owner, async (client) => {
      const { rows } = await client.query<Record<string, unknown>>(
        `SELECT p.prosecdef AS definer, p.proconfig AS config, p.provolatile AS volatility,
                pg_get_function_result(p.oid) AS result,
                has_function_privilege('spur_app', p.oid, 'EXECUTE') AS app,
                coalesce(p.proacl::text ~ '(^|[{,])=[a-zA-Z*]*X', true) AS public_exec
           FROM pg_proc p
          WHERE p.proname = 'tenant_identity_providers_for_reconcile'`,
      );
      expect(rows).toEqual([
        {
          definer: true,
          config: ['search_path=pg_catalog, public'],
          volatility: 's',
          result: 'TABLE(name text, enabled boolean)',
          app: true,
          public_exec: false,
        },
      ]);
    });
  });

  it('WP-810b AC8 REQ-SEC-001 setting the flag by hand gives spur_app no rows', async () => {
    const a = await tenantWithProvider(true);
    const rows = await app.db.transaction(async (tx) => {
      await tx.execute(sql`SELECT set_config('app.reconcile_identity_providers', 'on', true)`);
      return tx.execute(sql`SELECT name FROM tenant_identity_provider WHERE name = ${a.name}`);
    });
    expect(rows.rows).toEqual([]);
  });
});
