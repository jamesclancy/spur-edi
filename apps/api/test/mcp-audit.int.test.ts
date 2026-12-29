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
import {
  MCP_TOOL_CALL_ACTION,
  type ToolCallAuditWriter,
  type ToolCallUpdate,
  toolCallEntryId,
} from '@spur/graphql';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, inject, it } from 'vitest';
import { dbToolCallWriter } from '../src/mcp-audit.ts';

// WP-815 against Testcontainers Postgres with the WP-005 migrations and seed, as spur_app (RLS,
// audit_event append-only).
const env = inject('env');
const T = SEED_IDS.tenants;
const U = SEED_IDS.users;
let tick = 0;
const clock = { now: () => new Date(Date.UTC(2026, 11, 28, 10, 0, 0, tick++)) };

let owner: DbClient;
let app: DbClient;
let writer: ToolCallAuditWriter;

beforeAll(async () => {
  const database = `spur_mcp_audit_${randomBytes(6).toString('hex')}`;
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
  writer = dbToolCallWriter(createAuditRepository(app.db), clock);
});
afterAll(async () => {
  await app?.close();
  await owner?.close();
});

const rowsFor = (tenantId: string, callId: string) =>
  withTenant(app.db, tenantId, (tx) =>
    tx.select().from(auditEvent).where(eq(auditEvent.entityId, callId)).orderBy(asc(auditEvent.at)),
  );

const update = (callId: string, over: Partial<ToolCallUpdate> = {}): ToolCallUpdate => ({
  tenantId: T.acme,
  actorId: U.admin,
  call: { tool: 'search_documents', callId },
  operation: 'SearchArtifacts',
  outcome: 'ok',
  at: clock.now(),
  ...over,
});

describe('WP-815 REQ-MCP-008 Q-959 tool-call entries in Postgres', () => {
  it('AC1 REQ-MCP-008 the first request writes one audit_event keyed by the call id', async () => {
    const callId = randomUUID();
    await writer.writeToolCall(update(callId));
    const rows = await rowsFor(T.acme, callId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: toolCallEntryId(T.acme, callId),
      tenantId: T.acme,
      actorId: U.admin,
      action: MCP_TOOL_CALL_ACTION,
      entityType: 'mcp_tool_call',
      entityId: callId,
      before: null,
      after: { tool: 'search_documents', operations: ['SearchArtifacts'], outcome: 'ok' },
    });
  });

  // Q-977: audit_event is append-only for spur_app, so later requests add continuation rows.
  it('AC2 REQ-MCP-008 Q-977 three requests of a call leave the entry and two continuation rows', async () => {
    const callId = randomUUID();
    await writer.writeToolCall(update(callId, { operation: 'A' }));
    await writer.writeToolCall(update(callId, { operation: 'B' }));
    await writer.writeToolCall(update(callId, { operation: 'C', outcome: 'FORBIDDEN' }));
    const rows = await rowsFor(T.acme, callId);
    expect(rows.map((r) => r.after)).toEqual([
      { tool: 'search_documents', operations: ['A'], outcome: 'ok' },
      { tool: 'search_documents', operations: ['B'], outcome: 'ok', continuation: true },
      { tool: 'search_documents', operations: ['C'], outcome: 'FORBIDDEN', continuation: true },
    ]);
    expect(rows[0]?.id).toBe(toolCallEntryId(T.acme, callId));
    expect(rows.every((r) => r.action === MCP_TOOL_CALL_ACTION)).toBe(true);
  });

  it('AC2 REQ-SEC-001 one call id in two tenants writes one entry in each, neither visible to the other', async () => {
    const callId = randomUUID();
    await writer.writeToolCall(update(callId));
    await writer.writeToolCall(update(callId, { tenantId: T.globex }));
    const acme = await rowsFor(T.acme, callId);
    const globex = await rowsFor(T.globex, callId);
    expect(acme).toHaveLength(1);
    expect(globex).toHaveLength(1);
    expect(acme[0]?.tenantId).toBe(T.acme);
    expect(globex[0]?.tenantId).toBe(T.globex);
    expect(globex[0]?.after).not.toHaveProperty('continuation');
  });

  it('AC3 REQ-MCP-008 an invalid operation name or outcome is not stored as sent', async () => {
    const callId = randomUUID();
    await writer.writeToolCall(
      update(callId, { operation: "NAD+BY+ACME'", outcome: 'UNB+UNOA:3' }),
    );
    const [row] = await rowsFor(T.acme, callId);
    expect(row?.after).toEqual({
      tool: 'search_documents',
      operations: ['anonymous'],
      outcome: 'INTERNAL',
    });
  });
});
