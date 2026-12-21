import { randomBytes, randomUUID } from 'node:crypto';
import {
  createAuditRepository,
  createDbClient,
  type DbClient,
  migrateUp,
  SEED_IDS,
  seed,
  withTenant,
} from '@spur/db';
import { auditEvent } from '@spur/db/schema';
import { type AuditLog, createAuditLog, type Principal, REDACTED } from '@spur/graphql';
import { eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbAuditWriter } from '../src/audit.ts';

// AC10 against Testcontainers Postgres with the WP-005 migrations and seed, as spur_app (RLS).
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
const AT = new Date('2026-12-21T09:30:00.000Z');
const clock = { now: () => AT };
const principal: Principal = { kind: 'user', userId: U.admin, tenantId: T.acme, role: 'admin' };

let owner: DbClient;
let app: DbClient;
let audit: AuditLog;

beforeAll(async () => {
  const database = `spur_audit_${randomBytes(6).toString('hex')}`;
  const base = { host: env.pg.host, port: env.pg.port };
  const admin = new pg.Client({
    ...base,
    database: 'postgres',
    user: 'postgres',
    password: env.pg.superuserPassword,
  });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${database} OWNER spur_owner`);
  await admin.end();
  owner = createDbClient({ ...base, database, user: 'spur_owner', password: env.pg.ownerPassword });
  const migrator = await owner.pool.connect();
  await migrateUp(migrator);
  migrator.release();
  await seed(owner.db);
  app = createDbClient({ ...base, database, user: 'spur_app', password: env.pg.appPassword });
  audit = createAuditLog({
    principal,
    clock,
    writer: dbAuditWriter(createAuditRepository(app.db)),
  });
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

const rowsFor = (tenantId: string, entityId: string) =>
  withTenant(app.db, tenantId, (tx) =>
    tx.select().from(auditEvent).where(eq(auditEvent.entityId, entityId)),
  );

describe('AC10 REQ-API-008 REQ-SEC-008 REQ-SEC-001 audit writer', () => {
  it('REQ-API-008 record writes one audit_event in the tenant transaction, with actor and clock time', async () => {
    const entityId = randomUUID();
    await withTenant(app.db, T.acme, async (tx) => {
      await audit.record(
        {
          action: 'update',
          entityType: 'partner',
          entityId,
          before: { name: 'Old' },
          after: { name: 'New' },
        },
        { tx },
      );
      // Visible inside the mutation's transaction before it commits.
      const inside = await tx.select().from(auditEvent).where(eq(auditEvent.entityId, entityId));
      expect(inside).toHaveLength(1);
    });
    const rows = await rowsFor(T.acme, entityId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      tenantId: T.acme,
      actorId: U.admin,
      action: 'update',
      entityType: 'partner',
      before: { name: 'Old' },
      after: { name: 'New' },
      at: AT,
    });
  });

  it('REQ-API-008 the row rolls back with the mutation transaction', async () => {
    const entityId = randomUUID();
    await expect(
      withTenant(app.db, T.acme, async (tx) => {
        await audit.record({ action: 'delete', entityType: 'partner', entityId }, { tx });
        throw new Error('mutation failed');
      }),
    ).rejects.toThrow('mutation failed');
    expect(await rowsFor(T.acme, entityId)).toEqual([]);
  });

  it('REQ-API-008 without a transaction the row gets a tenant transaction of its own', async () => {
    const entityId = randomUUID();
    await audit.record({ action: 'create', entityType: 'channel', entityId, after: { code: 'C' } });
    expect(await rowsFor(T.acme, entityId)).toHaveLength(1);
  });

  it('REQ-SEC-008 a secret-named key in before or after is stored redacted', async () => {
    const entityId = randomUUID();
    await audit.record({
      action: 'update',
      entityType: 'channel',
      entityId,
      before: { host: 'a', settings: { password: 'old-pass' } },
      after: { host: 'b', settings: { password: 'new-pass', privateKey: 'pem' } },
    });
    const [row] = await rowsFor(T.acme, entityId);
    expect(row?.before).toEqual({ host: 'a', settings: {} });
    expect(row?.after).toEqual({ host: 'b', settings: {} });
    expect(JSON.stringify(row)).not.toMatch(/old-pass|new-pass|pem/);
  });

  it('REQ-SEC-008 setChannelSecret stores only the fact of the change', async () => {
    const entityId = randomUUID();
    await audit.record({
      action: 'setChannelSecret',
      entityType: 'channel',
      entityId,
      after: { username: 'edi', password: 'p' },
    });
    const [row] = await rowsFor(T.acme, entityId);
    expect(row?.after).toEqual({ username: REDACTED });
  });

  it('REQ-SEC-003 the repository rejects an unredacted image', async () => {
    const repo = createAuditRepository(app.db);
    await expect(
      repo.insert({
        id: randomUUID(),
        tenantId: T.acme,
        actorId: U.admin,
        action: 'update',
        entityType: 'channel',
        entityId: randomUUID(),
        before: null,
        after: { password: 'p' },
        at: AT,
      }),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('REQ-SEC-001 the row is invisible to another tenant', async () => {
    const entityId = randomUUID();
    await audit.record({ action: 'create', entityType: 'partner', entityId, after: { code: 'P' } });
    expect(await rowsFor(T.acme, entityId)).toHaveLength(1);
    expect(await rowsFor(T.globex, entityId)).toEqual([]);
  });

  it('REQ-SEC-001 a row for one tenant cannot be written in another tenant transaction', async () => {
    await expect(
      withTenant(app.db, T.globex, (tx) =>
        audit.record({ action: 'create', entityType: 'partner', entityId: randomUUID() }, { tx }),
      ),
    ).rejects.toThrow();
  });
});
