import { usePersistedOperations } from '@graphql-yoga/plugin-persisted-operations';
import type { Logger } from '@spur/adapters-local';
import {
  type AuditWriter,
  apiError,
  createContext,
  createContextLogger,
  createLimitsRule,
  createMockSources,
  createMockWorld,
  DEFAULT_INTROSPECTION_LIMITS,
  type McpRequest,
  type McpRule,
  maskError,
  memoryToolCallWriter,
  type OperationLimits,
  type Principal,
  parseMcpCallHeaders,
  rateLimited,
  type Sources,
  type SpurContext,
  schema,
  type ToolCallAuditWriter,
  type UploadsSource,
  type World,
} from '@spur/graphql';
import type { BlobStore, Clock } from '@spur/ports';
import { getOperationAST, Kind, NoSchemaIntrospectionCustomRule, parse } from 'graphql';
import { createYoga, type GraphQLParams, type Plugin, useReadinessCheck } from 'graphql-yoga';
import { type Authenticator, anonymousSession, hasCredential, type Session } from './auth.ts';
import { createMcpCallAudit } from './mcp-audit.ts';
import { type PersistedDocuments, persistedDocumentKey } from './persisted-documents.ts';
import type { RateLimiter } from './rate-limit.ts';

export interface ApiServerDeps {
  authenticator: Authenticator;
  clock: Clock;
  /**
   * `SPUR_ENV=production`: only operations from the persisted-document manifests run, and
   * GraphiQL and schema introspection are off (REQ-API-006, -007).
   */
  production: boolean;
  /** Hash to document text, from the web and CLI builds' manifests (REQ-API-006). */
  persistedDocuments?: PersistedDocuments;
  /**
   * The hashes of `persistedDocuments` that came from the MCP manifest (WP-816): a request for one
   * is an MCP request whatever headers it sends (CR-094), and its payload fields are guarded.
   */
  mcpDocuments?: ReadonlySet<string>;
  /**
   * OAuth client ids whose access tokens are MCP requests (CR-094, `SPUR_MCP_CLIENT_IDS`): the
   * hosted MCP server's tokens always come from such a client (WP-819).
   */
  mcpClientIds?: ReadonlySet<string>;
  /** Postgres reachable and adapters constructed (`/readyz`); a throw counts as not ready. */
  ready: () => Promise<boolean>;
  logger: Logger;
  /** Presigns upload URLs for the Q-073 staging keys (REQ-API-005). */
  blobs: Pick<BlobStore, 'presignPut'>;
  /**
   * The headers an upload URL is signed with, when the store signs more than `presignPutHeaders`:
   * the `aws` set with retention tagging on adds the tag header (Q-716).
   */
  uploadHeaders?: UploadsSource['headers'];
  /** Depth 10 and cost 10,000 unless overridden (REQ-API-007, Q-075 point 3). */
  limits?: Partial<OperationLimits>;
  /** Where `ctx.audit` writes; the mock world's audit events when absent. */
  auditWriter?: AuditWriter;
  /** Where MCP tool-call entries go (WP-815); the mock world's audit events when absent. */
  toolCallWriter?: ToolCallAuditWriter;
  /** Mock records for the areas WP-502 to WP-505 have not moved onto sources yet. */
  world?: World;
  /**
   * The real sources of the areas that have moved off the mock world, for one request's
   * principal (WP-505: admin and counters). Areas it leaves out stay on the mock world.
   */
  sources?: (principal: Principal) => Partial<Sources>;
  /**
   * REQ-API-014 (WP-801): counts every authenticated request, after authentication and before
   * anything else runs. `buildApi` always passes one; unit tests of other areas leave it out.
   */
  rateLimiter?: RateLimiter;
}

/** First `extensions.code` of a result, for the operation log line. */
const errorCodeOf = (result: unknown): string | null => {
  const errors = (result as { errors?: readonly { extensions?: { code?: unknown } }[] }).errors;
  const code = errors?.[0]?.extensions?.code;
  return errors?.length ? (typeof code === 'string' ? code : 'INTERNAL') : null;
};

/**
 * One structured line per operation (REQ-CON-008): tenant, operation name, duration and error
 * code. Never variables, payloads, tokens or secrets. It also gives `ctx.log` the operation name
 * from the parsed document.
 */
function useOperationLog(logger: Logger, clock: Clock): Plugin<SpurContext> {
  return {
    onExecute({ args }) {
      const started = clock.now().getTime();
      const ctx = args.contextValue;
      const operationName = getOperationAST(args.document, args.operationName)?.name?.value ?? null;
      ctx.log = createContextLogger(logger, { tenantId: ctx.principal.tenantId, operationName });
      return {
        onExecuteDone({ result }) {
          logger.info('graphql operation', {
            tenantId: ctx.principal.tenantId,
            operationName,
            durationMs: clock.now().getTime() - started,
            errorCode: errorCodeOf(result),
          });
        },
      };
    },
  };
}

/**
 * The depth and cost rule runs with the standard validation rules, before execution
 * (REQ-API-007). Production turns schema introspection off and counts every field, `__typename`
 * included, against the ordinary limits. Development gives `__schema` and `__type` their own
 * bounded allowance, so GraphiQL loads but nested or aliased introspection is still rejected.
 */
function useOperationLimits(limits: Partial<OperationLimits>, production: boolean): Plugin {
  const { introspection: _ignored, ...ordinary } = limits;
  const rule = production
    ? createLimitsRule(ordinary)
    : createLimitsRule({ introspection: DEFAULT_INTROSPECTION_LIMITS, ...limits });
  return {
    onValidate({ addValidationRule }) {
      if (production) addValidationRule(NoSchemaIntrospectionCustomRule);
      addValidationRule(rule);
    },
  };
}

/**
 * The persisted id of an operation: `documentId` as the web client sends it (GraphQL Codegen
 * client preset, WP-506: `sha256:<hex>`), or an APQ-style `extensions.persistedQuery.sha256Hash`
 * (bare hex). `persistedDocumentKey` turns either into the manifest key (Q-581).
 */
function persistedId(params: GraphQLParams): string | null {
  const documentId = (params as { documentId?: unknown }).documentId;
  if (typeof documentId === 'string') return documentId;
  const pq = (params.extensions as { persistedQuery?: { sha256Hash?: unknown } } | undefined)
    ?.persistedQuery;
  return typeof pq?.sha256Hash === 'string' ? pq.sha256Hash : null;
}

const badRequest = (message: string) => () => {
  const error = apiError('BAD_USER_INPUT', message);
  error.extensions.http = { status: 400 };
  return error;
};

/**
 * REQ-API-006: production runs only operations whose hash is in the manifests and rejects
 * ad-hoc documents; development also accepts ad-hoc documents (and GraphiQL).
 */
function useTrustedDocuments(production: boolean, documents: PersistedDocuments): Plugin {
  return usePersistedOperations({
    allowArbitraryOperations: !production,
    extractPersistedOperationId: persistedId,
    getPersistedOperation: (id) => {
      const key = persistedDocumentKey(id);
      return key === null ? null : (documents.get(key) ?? null);
    },
    customErrors: {
      notFound: badRequest('Unknown persisted document'),
      keyNotFound: badRequest('A persisted document id is required'),
      persistedQueryOnly: badRequest('Only persisted documents are accepted'),
    },
  });
}

/**
 * Whether a request is an MCP request, and its tool-call id (CR-094). Any one rule is enough: the
 * `Spur-Mcp-Tool` or `Spur-Mcp-Call` header (malformed or half-present headers were refused with
 * 400 as the request was parsed, WP-815); the document to run is one of the MCP manifest's,
 * however the client named it (by hash, as an APQ hash or as text); or the verified token was
 * issued to an MCP app client. The last two do not depend on anything the client chooses to send,
 * so leaving headers out never turns an MCP request into a console one.
 */
export function mcpRequestOf(
  request: Request,
  query: unknown,
  session: Pick<Session, 'clientId'>,
  mcp: { texts: ReadonlySet<string>; clientIds: ReadonlySet<string> },
): McpRequest | null {
  const rules: McpRule[] = [];
  const call = parseMcpCallHeaders(request.headers);
  if (call !== null) rules.push('headers');
  if (typeof query === 'string' && mcp.texts.has(query)) rules.push('manifest');
  if (session.clientId !== undefined && mcp.clientIds.has(session.clientId)) rules.push('client');
  return rules.length === 0 ? null : { rules, callId: call?.callId ?? null };
}

/** The root fields any caller may run without credentials (CR-091). */
const PUBLIC_FIELDS: ReadonlySet<string> = new Set(['signInOptions', '__typename']);

/**
 * True when the operation to run is a query whose every root selection is a public field
 * (WP-809 AC4): only then is a request without credentials answered rather than refused. A
 * document that does not parse, or uses fragments at the root, is not public.
 */
export function isPublicOperation(query: unknown, operationName: string | null | undefined) {
  if (typeof query !== 'string') return false;
  try {
    const op = getOperationAST(parse(query, { maxTokens: 200 }), operationName ?? undefined);
    return (
      op?.operation === 'query' &&
      op.selectionSet.selections.every(
        (s) => s.kind === Kind.FIELD && PUBLIC_FIELDS.has(s.name.value),
      )
    );
  } catch {
    return false;
  }
}

/**
 * Upload staging over the BlobStore port (REQ-API-005, Q-073). The metadata goes to the store,
 * which signs it into the presigned PUT (CR-025), with `headers` when it signs more (Q-716).
 */
export function blobUploadsSource(
  blobs: Pick<BlobStore, 'presignPut'>,
  headers?: UploadsSource['headers'],
): UploadsSource {
  return {
    presignPut: (key, ttlSeconds, meta) => blobs.presignPut(key, ttlSeconds, meta),
    ...(headers === undefined ? {} : { headers }),
  };
}

/**
 * The GraphQL Yoga instance every entry point serves (REQ-ARC-005): authentication and tenant
 * scope per request, rate limits (REQ-API-014), trusted documents, depth and cost limits, scope-auth, error masking
 * (REQ-API-004), `/healthz` and `/readyz`.
 */
export function createApiServer(deps: ApiServerDeps) {
  const world = deps.world ?? createMockWorld();
  const uploads = blobUploadsSource(deps.blobs, deps.uploadHeaders);
  const documents = deps.persistedDocuments ?? new Map<string, string>();
  // CR-094: the trusted persisted-documents plugin replaces a hash with its text before the
  // context is built, so the MCP manifest is matched by the text that will run.
  const mcp = {
    texts: new Set(
      [...(deps.mcpDocuments ?? [])].flatMap((hash) => {
        const text = documents.get(hash);
        return text === undefined ? [] : [text];
      }),
    ),
    clientIds: deps.mcpClientIds ?? new Set<string>(),
  };
  const mcpAudit = createMcpCallAudit({
    writer: deps.toolCallWriter ?? memoryToolCallWriter(world, deps.clock),
    clock: deps.clock,
    logger: deps.logger,
  });
  return createYoga<Record<string, unknown>, SpurContext>({
    schema,
    graphqlEndpoint: '/graphql',
    healthCheckEndpoint: '/healthz',
    graphiql: !deps.production,
    landingPage: false,
    maskedErrors: { maskError: (error) => maskError(error) },
    context: async ({ request, params }) => {
      // CR-091: without credentials, only a public operation runs, as the anonymous principal.
      const session =
        !hasCredential(request.headers) && isPublicOperation(params.query, params.operationName)
          ? anonymousSession()
          : await deps.authenticator.authenticate(request.headers);
      // WP-815: from here on a refused MCP tool call is still audited.
      mcpAudit.authenticated(request, session.principal);
      // After the MCP audit has the caller, so a refused tool call is audited as RATE_LIMITED.
      // Refused unauthenticated requests stay under the WAF limits (Q-694); anonymous ones share
      // one deployment window (SPEC-Q-1065). The limiter fails open.
      if (deps.rateLimiter) {
        const decision = await deps.rateLimiter.check(session.principal, 'graphql');
        if (!decision.allowed) throw rateLimited(decision.retryAfterSeconds);
      }
      return createContext({
        principal: session.principal,
        clock: deps.clock,
        // WP-502 to WP-505 replace the mock areas with their Postgres and tracking sources.
        sources: {
          ...createMockSources(
            world,
            session.principal.tenantId,
            deps.clock,
            session.principal.userId,
          ),
          ...deps.sources?.(session.principal),
          identity: session.identity,
          uploads,
        },
        world,
        logger: deps.logger,
        operationName: params.operationName ?? null,
        mcp: mcpRequestOf(request, params.query, session, mcp),
        ...(deps.auditWriter ? { auditWriter: deps.auditWriter } : {}),
      });
    },
    plugins: [
      useTrustedDocuments(deps.production, documents),
      useOperationLimits(deps.limits ?? {}, deps.production),
      useReadinessCheck({
        endpoint: '/readyz',
        check: async () => {
          try {
            return await deps.ready();
          } catch {
            return false;
          }
        },
      }),
      useOperationLog(deps.logger, deps.clock),
      mcpAudit.plugin,
    ],
  });
}

export type ApiServer = ReturnType<typeof createApiServer>;
