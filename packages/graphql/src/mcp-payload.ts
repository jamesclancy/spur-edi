import { newId } from '@spur/domain';
import {
  defaultFieldResolver,
  type GraphQLFieldResolver,
  type GraphQLSchema,
  isObjectType,
} from 'graphql';
import { hasRole, type SpurContext } from './builder.ts';
import { forbidden, mcpPayloadAccessOff } from './errors.ts';

// MCP payload access (CR-094, Q-957, REQ-MCP-004, REQ-MCP-010). On an MCP request every payload
// field resolves only when the tenant's `mcpPayloadAccess` setting is on and the role is Operator
// or above; each resolved one writes an `mcp.payload_read` audit entry. The check wraps the
// field's own resolver, so its role check and the tenant and scope of the parent still apply: it
// only ever adds a refusal (Q-1032; the cross-scope suite runs it with MCP origins).

/** The audit action of one payload field resolved on an MCP request (CR-094). */
export const MCP_PAYLOAD_READ_ACTION = 'mcp.payload_read';

/** What a payload read is recorded against. */
interface PayloadEntity {
  entityType: string;
  /** Null when the record has no id of its own (Q-1033). */
  entityId: string | null;
}

const idOf = (parent: unknown): string => (parent as { id: string }).id;
const record = (entityType: string) => (parent: unknown) => ({
  entityType,
  entityId: idOf(parent),
});
// Q-1033: parse results, dry-run outputs and presigned uploads have no id; their reads are
// recorded against the tool call (or, without one, the request).
const noId = (entityType: string) => () => ({ entityType, entityId: null });

/** Schema coordinates of every payload field REQ-MCP-004 lists, with what each one reads. */
const PAYLOAD_ENTITIES = {
  'Artifact.tree': record('artifact'),
  'Artifact.downloadUrl': record('artifact'),
  'ParseResult.tree': noId('parse_result'),
  'MappingTestCase.inputDownloadUrl': record('mapping_test_case'),
  'MappingTestCase.expectedDownloadUrl': record('mapping_test_case'),
  'MappingTestCaseResult.output': (parent: unknown) => ({
    entityType: 'mapping_test_case',
    entityId: idOf((parent as { testCase: unknown }).testCase),
  }),
  'MappingTestCaseResult.diff': (parent: unknown) => ({
    entityType: 'mapping_test_case',
    entityId: idOf((parent as { testCase: unknown }).testCase),
  }),
  'DryRunOutput.preview': noId('dry_run_output'),
  'ConfigBundle.downloadUrl': record('config_bundle'),
  'PresignedUpload.url': noId('presigned_upload'),
} as const satisfies Record<string, (parent: unknown) => PayloadEntity>;

export type McpPayloadField = keyof typeof PAYLOAD_ENTITIES;

/** The payload fields of REQ-MCP-004, as schema coordinates. */
export const MCP_PAYLOAD_FIELDS = Object.keys(PAYLOAD_ENTITIES) as readonly McpPayloadField[];

/** One request's setting read, audited reads and fallback entity id. */
interface RequestState {
  access?: Promise<boolean>;
  audited: Map<string, Promise<void>>;
  requestId?: string;
}

const states = new WeakMap<SpurContext, RequestState>();

function stateOf(ctx: SpurContext): RequestState {
  let state = states.get(ctx);
  if (state === undefined) {
    state = { audited: new Map() };
    states.set(ctx, state);
  }
  return state;
}

/**
 * The setting first, then the role (CR-094). The setting is read once per request and never
 * kept beyond it, so turning it off takes effect on the next request; a failed read refuses.
 */
async function checkAccess(ctx: SpurContext): Promise<void> {
  const tenantId = ctx.principal.tenantId;
  if (tenantId === null) throw forbidden('Choose a tenant first');
  const state = stateOf(ctx);
  state.access ??= ctx.sources.identity.mcpPayloadAccess(tenantId);
  if ((await state.access) !== true) throw mcpPayloadAccessOff();
  if (!hasRole(ctx.principal.role, 'operator')) throw forbidden();
}

/** One entry per entity and field per request; never the content (REQ-SEC-009). */
function auditRead(ctx: SpurContext, field: McpPayloadField, entity: PayloadEntity) {
  const state = stateOf(ctx);
  const callId = ctx.mcp?.callId ?? null;
  if (entity.entityId === null && callId === null) state.requestId ??= newId(ctx.clock);
  const entityId = entity.entityId ?? callId ?? (state.requestId as string);
  const key = `${field} ${entityId}`;
  let pending = state.audited.get(key);
  if (pending === undefined) {
    pending = ctx.audit.record({
      action: MCP_PAYLOAD_READ_ACTION,
      entityType: entity.entityType,
      entityId,
      before: null,
      after: { field, callId },
    });
    state.audited.set(key, pending);
  }
  return pending;
}

function guard(
  field: McpPayloadField,
  resolve: GraphQLFieldResolver<unknown, SpurContext>,
): GraphQLFieldResolver<unknown, SpurContext> {
  const entityOf = PAYLOAD_ENTITIES[field];
  const guarded: GraphQLFieldResolver<unknown, SpurContext> = async (parent, args, ctx, info) => {
    await checkAccess(ctx);
    const value: unknown = await resolve(parent, args, ctx, info);
    // The read is audited before the value leaves; an audit failure fails the field.
    if (value !== null && value !== undefined) await auditRead(ctx, field, entityOf(parent));
    return value;
  };
  // Requests that are not MCP requests run the field's own resolver, unchanged.
  return (parent, args, ctx, info) =>
    ctx.mcp == null ? resolve(parent, args, ctx, info) : guarded(parent, args, ctx, info);
}

/**
 * Wraps the resolver of every payload field of `schema` with the MCP check, and marks each with
 * `extensions.mcpPayloadField`. Throws when a listed field is missing, so a rename cannot leave
 * a payload field unguarded.
 */
export function guardMcpPayloadFields(schema: GraphQLSchema): GraphQLSchema {
  for (const coordinate of MCP_PAYLOAD_FIELDS) {
    const [typeName = '', fieldName = ''] = coordinate.split('.');
    const type = schema.getType(typeName);
    const field = isObjectType(type) ? type.getFields()[fieldName] : undefined;
    if (field === undefined) throw new Error(`Payload field ${coordinate} is not in the schema`);
    const resolve = (field.resolve ?? defaultFieldResolver) as GraphQLFieldResolver<
      unknown,
      SpurContext
    >;
    field.resolve = guard(coordinate, resolve) as typeof field.resolve;
    field.extensions = { ...field.extensions, mcpPayloadField: coordinate };
  }
  return schema;
}
