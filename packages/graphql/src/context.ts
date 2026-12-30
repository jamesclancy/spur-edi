import type { ClockLike } from '@spur/domain';
import { type AuditWriter, createAuditLog, memoryAuditWriter } from './audit.ts';
import type { McpRequest, Principal, SpurContext } from './builder.ts';
import { forbidden } from './errors.ts';
import { type BaseLogger, createContextLogger, silentLogger } from './log.ts';
import type { TenantData, World } from './records.ts';
import { scopeSources } from './scope.ts';
import { createLoaders, type Sources } from './sources/index.ts';

export interface ContextInput {
  principal: Principal;
  clock: ClockLike;
  sources: Sources;
  /** Mock records for the areas not yet on `sources`. */
  world: World;
  /** Where `ctx.audit` writes; defaults to the mock world's audit events. */
  auditWriter?: AuditWriter;
  /** Base of `ctx.log`; defaults to a silent logger. */
  logger?: BaseLogger;
  /** Operation name the client sent, for `ctx.log` until the document is parsed. */
  operationName?: string | null;
  /** CR-094: the request is an MCP request; absent or null for any other. */
  mcp?: McpRequest | null;
}

/** A tenant with no records, for a tenant the mock world does not know. */
export function emptyTenantData(): TenantData {
  return {
    partners: [],
    partnerGroups: [],
    envelopeProfiles: [],
    channels: [],
    routes: [],
    rules: [],
    grammars: [],
    mappings: [],
    codeLists: [],
    counters: [],
    runs: [],
    artifacts: [],
    apiKeys: [],
    auditEvents: [],
    configBundles: [],
  };
}

/** The tenant of the request; FORBIDDEN before a tenant is chosen (Q-070). */
export function tenantIdOf(ctx: Pick<SpurContext, 'principal'>): string {
  if (ctx.principal.tenantId === null) throw forbidden('Choose a tenant first');
  return ctx.principal.tenantId;
}

/** Stands in for tenant data before a tenant is chosen: any read is FORBIDDEN (Q-070). */
const noTenantData = (): TenantData =>
  new Proxy({} as TenantData, {
    get() {
      throw forbidden('Choose a tenant first');
    },
  });

/**
 * The per-request context (WP-501): fresh loaders every time. A plain object (no getters), so
 * Yoga can merge it into its own context.
 */
export function createContext(input: ContextInput): SpurContext {
  const { principal, clock, world } = input;
  // REQ-SEC-015: every area that reads or acts on artifacts goes through the scope, here only.
  const sources = scopeSources(input.sources, principal);
  const tenantId = principal.tenantId;
  if (tenantId !== null) world.data[tenantId] ??= emptyTenantData();
  return {
    principal,
    mcp: input.mcp ?? null,
    clock,
    sources,
    loaders: createLoaders(sources),
    audit: createAuditLog({
      principal,
      clock,
      writer: input.auditWriter ?? memoryAuditWriter(world),
    }),
    log: createContextLogger(input.logger ?? silentLogger, {
      tenantId,
      operationName: input.operationName ?? null,
    }),
    world,
    data: tenantId === null ? noTenantData() : (world.data[tenantId] as TenantData),
  };
}
