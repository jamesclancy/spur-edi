import { createHash } from 'node:crypto';
import { auditImage, type ClockLike, newId, SPUR_ID_NAMESPACE } from '@spur/domain';
import { z } from 'zod';
import type { Principal } from './builder.ts';
import { apiError, forbidden } from './errors.ts';
import type { AuditEventRec, World } from './records.ts';

/** What a mutation records (REQ-API-008); actor, tenant and time come from the context. */
export interface AuditEntry {
  action: string;
  entityType: string;
  entityId: string;
  /** Null or absent for a create. */
  before?: Record<string, unknown> | null;
  /** Null or absent for a delete. */
  after?: Record<string, unknown> | null;
}

/** One redacted `audit_event` row, ready to store. */
export interface AuditRow {
  id: string;
  tenantId: string;
  actorId: string;
  action: string;
  entityType: string;
  entityId: string;
  before: Record<string, unknown> | null;
  after: Record<string, unknown> | null;
  at: Date;
}

/**
 * Stores audit rows. The API's writer inserts into Postgres: inside `tx` when one is given (the
 * mutation's `withTenant` transaction, a `TenantTx` from @spur/db), otherwise in a tenant
 * transaction of its own. The mock writer keeps rows in memory.
 */
export interface AuditWriter {
  // `tx` is opaque here: packages/graphql does not depend on @spur/db.
  write(row: AuditRow, tx?: unknown): Promise<void>;
}

/** `ctx.audit`: every mutation records its change through it (REQ-API-008, REQ-SEC-008). */
export interface AuditLog {
  /**
   * `tenantId` names the tenant of a change the request's tenant does not own; only
   * `acceptInvitation` sets it, to the tenant its token belongs to (CR-089).
   */
  record(entry: AuditEntry, options?: { tx?: unknown; tenantId?: string }): Promise<void>;
}

/** Actions whose every value is a secret: only the fact of the change is kept (REQ-SEC-003). */
export const SECRET_ACTIONS: ReadonlySet<string> = new Set(['setChannelSecret']);

export const REDACTED = '[REDACTED]';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Every leaf value replaced by REDACTED; keys and structure stay. */
function redactAll(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactAll);
  if (isPlainObject(value)) {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, redactAll(v)]));
  }
  return REDACTED;
}

/**
 * The image as stored: secret-named keys removed (domain `auditImage`, REQ-SEC-003), and for a
 * secret action every remaining value redacted.
 */
export function redactAuditImage(
  action: string,
  image: Record<string, unknown> | null | undefined,
): Record<string, unknown> | null {
  const stripped = auditImage(image);
  if (stripped === null) return null;
  return SECRET_ACTIONS.has(action) ? (redactAll(stripped) as Record<string, unknown>) : stripped;
}

/** `ctx.audit` for one request: actor from the principal, time from the clock. */
export function createAuditLog(deps: {
  principal: Principal;
  clock: ClockLike;
  writer: AuditWriter;
}): AuditLog {
  return {
    async record(entry, options = {}) {
      const { userId } = deps.principal;
      const tenantId = options.tenantId ?? deps.principal.tenantId;
      if (tenantId === null) throw forbidden('Choose a tenant first');
      const row: AuditRow = {
        id: newId(deps.clock),
        tenantId,
        actorId: userId,
        action: entry.action,
        entityType: entry.entityType,
        entityId: entry.entityId,
        before: redactAuditImage(entry.action, entry.before),
        after: redactAuditImage(entry.action, entry.after),
        at: deps.clock.now(),
      };
      await deps.writer.write(row, options.tx);
    },
  };
}

/** Keeps audit rows in the mock world's tenant data, so `pnpm api:mock` and `auditEvents` work. */
export function memoryAuditWriter(world: World): AuditWriter {
  return {
    async write(row) {
      const data = world.data[row.tenantId];
      if (data === undefined) return;
      const rec: AuditEventRec = {
        id: row.id,
        actorId: row.actorId,
        action: row.action,
        entityType: row.entityType,
        entityId: row.entityId,
        before: row.before,
        after: row.after,
        at: row.at.toISOString(),
      };
      data.auditEvents.push(rec);
    },
  };
}

/** A source's `RecordAudit` over the request's `ctx.audit`. */
export const recordAudit =
  (ctx: { audit: AuditLog }) =>
  (entry: AuditEntry, tx?: unknown): Promise<void> =>
    ctx.audit.record(entry, { tx });

// -- MCP tool calls (WP-815, Q-959, REQ-MCP-008)

/** Header naming the MCP tool a request belongs to. */
export const MCP_TOOL_HEADER = 'spur-mcp-tool';
/** Header carrying the tool call's id, a UUID the MCP server makes per call. */
export const MCP_CALL_HEADER = 'spur-mcp-call';

export const MCP_TOOL_CALL_ACTION = 'mcp.tool_call';
export const MCP_TOOL_CALL_ENTITY = 'mcp_tool_call';

/** Lower-case letters, digits, `_` and `.`, at most 64 (WP-815 deliverable 1). */
const toolNameSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9_.]+$/);
const mcpCallHeadersSchema = z.object({ tool: toolNameSchema, callId: z.uuid() });

export interface McpCall {
  tool: string;
  /** Lower case, so one call id is one entry whatever case the client sent. */
  callId: string;
}

/**
 * The tool-call headers of a request: null when neither is present; a 400 `BAD_USER_INPUT` when
 * only one is, or either is malformed. The values are untrusted and never echoed back.
 */
export function parseMcpCallHeaders(headers: Pick<Headers, 'get'>): McpCall | null {
  const tool = headers.get(MCP_TOOL_HEADER);
  const callId = headers.get(MCP_CALL_HEADER);
  if (tool === null && callId === null) return null;
  const parsed = mcpCallHeadersSchema.safeParse({ tool, callId });
  if (!parsed.success) {
    const error = apiError(
      'BAD_USER_INPUT',
      `Send both ${MCP_TOOL_HEADER} (lower-case letters, digits, _ and ., at most 64) and ` +
        `${MCP_CALL_HEADER} (a UUID), or neither`,
    );
    error.extensions.http = { status: 400 };
    throw error;
  }
  return { tool: parsed.data.tool, callId: parsed.data.callId.toLowerCase() };
}

/** A GraphQL operation name as the language allows it, bounded; anything else is not stored. */
const operationNameSchema = z
  .string()
  .max(100)
  .regex(/^[_A-Za-z][_0-9A-Za-z]*$/);
/** `ok`, or an error code of the API's shape. */
const outcomeSchema = z
  .string()
  .max(40)
  .regex(/^(ok|[A-Z][A-Z_]*)$/);

/** The operation name as stored: a valid GraphQL name, or `anonymous`. */
export const toolCallOperationName = (name: unknown): string =>
  operationNameSchema.safeParse(name).success ? (name as string) : 'anonymous';

/** The outcome as stored: `ok`, an error code, or `INTERNAL` for anything else. */
export const toolCallOutcome = (outcome: unknown): string =>
  outcomeSchema.safeParse(outcome).success ? (outcome as string) : 'INTERNAL';

/** What one request of a tool call adds to its entry. */
export interface ToolCallUpdate {
  tenantId: string;
  actorId: string;
  call: McpCall;
  /** The GraphQL operation name; null or invalid names are stored as `anonymous`. */
  operation: string | null;
  outcome: string;
  at: Date;
}

/**
 * The `after` image of a tool-call row: never arguments, variables or results (Q-959). One
 * operation per row; `continuation` marks every row after the call's first (Q-977).
 */
export interface ToolCallImage {
  tool: string;
  operations: string[];
  outcome: string;
  continuation?: true;
  [key: string]: unknown;
}

/** Stores tool-call rows: the memory writer in the mock world, the API's in Postgres. */
export interface ToolCallAuditWriter {
  writeToolCall(update: ToolCallUpdate): Promise<void>;
}

/** RFC 9562 UUIDv5 (SHA-1) of `name` in the Spur namespace. */
function uuidV5(name: string): string {
  const namespace = Buffer.from(SPUR_ID_NAMESPACE.replaceAll('-', ''), 'hex');
  const hash = createHash('sha1').update(namespace).update(name, 'utf8').digest();
  hash[6] = ((hash[6] as number) & 0x0f) | 0x50;
  hash[8] = ((hash[8] as number) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The entry's row id: derived from tenant and call id, so a retried first request cannot write
 * a second entry, and one call id in two tenants gives two unrelated rows.
 */
export const toolCallEntryId = (tenantId: string, callId: string): string =>
  uuidV5(`mcp.tool_call:${tenantId}:${callId.toLowerCase()}`);

/**
 * The row of one request of a tool call (Q-977): the first request's row is the entry, under its
 * derived id; a later request's row is a continuation with an id of its own and the same call id
 * as entity id. `audit_event` stays append-only, so rows are never changed afterwards.
 */
export function toolCallRow(
  update: ToolCallUpdate,
  continuation: boolean,
  clock: ClockLike,
): AuditRow {
  const after: ToolCallImage = {
    tool: update.call.tool,
    operations: [toolCallOperationName(update.operation)],
    outcome: toolCallOutcome(update.outcome),
    ...(continuation ? { continuation: true } : {}),
  };
  return {
    id: continuation ? newId(clock) : toolCallEntryId(update.tenantId, update.call.callId),
    tenantId: update.tenantId,
    actorId: update.actorId,
    action: MCP_TOOL_CALL_ACTION,
    entityType: MCP_TOOL_CALL_ENTITY,
    entityId: update.call.callId,
    before: null,
    after,
    at: update.at,
  };
}

/** Tool-call rows in the mock world's audit events, as Postgres stores them (Q-977). */
export function memoryToolCallWriter(world: World, clock: ClockLike): ToolCallAuditWriter {
  const writer = memoryAuditWriter(world);
  return {
    async writeToolCall(update) {
      const entryId = toolCallEntryId(update.tenantId, update.call.callId);
      const exists = world.data[update.tenantId]?.auditEvents.some((e) => e.id === entryId);
      await writer.write(toolCallRow(update, exists === true, clock));
    },
  };
}
