import type { Logger } from '@spur/adapters-local';
import {
  type AuditWriter,
  createContext,
  createContextLogger,
  createLimitsRule,
  createMockWorld,
  DEFAULT_INTROSPECTION_LIMITS,
  maskError,
  type OperationLimits,
  type SpurContext,
  schema,
  type UploadsSource,
  type World,
} from '@spur/graphql';
import type { BlobStore, Clock } from '@spur/ports';
import { getOperationAST, NoSchemaIntrospectionCustomRule } from 'graphql';
import { createYoga, type Plugin, useReadinessCheck } from 'graphql-yoga';
import type { Authenticator } from './auth.ts';

export interface ApiServerDeps {
  authenticator: Authenticator;
  clock: Clock;
  /** `SPUR_ENV=production` turns GraphiQL and schema introspection off (REQ-API-006, -007). */
  production: boolean;
  /** Postgres reachable and adapters constructed (`/readyz`); a throw counts as not ready. */
  ready: () => Promise<boolean>;
  logger: Logger;
  /** Presigns upload URLs for the Q-073 staging keys (REQ-API-005). */
  blobs: Pick<BlobStore, 'presignPut'>;
  /** Depth 10 and cost 10,000 unless overridden (REQ-API-007, Q-075 point 3). */
  limits?: Partial<OperationLimits>;
  /** Where `ctx.audit` writes; the mock world's audit events when absent. */
  auditWriter?: AuditWriter;
  /** Mock records for the areas WP-502 to WP-505 have not moved onto sources yet. */
  world?: World;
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
 * Upload staging over the BlobStore port (REQ-API-005, Q-073). The metadata goes to the store,
 * which signs it into the presigned PUT (CR-025).
 */
function blobUploadsSource(blobs: Pick<BlobStore, 'presignPut'>): UploadsSource {
  return { presignPut: (key, ttlSeconds, meta) => blobs.presignPut(key, ttlSeconds, meta) };
}

/**
 * The GraphQL Yoga instance every entry point serves (REQ-ARC-005): authentication and tenant
 * scope per request, depth and cost limits, scope-auth, error masking
 * (REQ-API-004), `/healthz` and `/readyz`.
 */
export function createApiServer(deps: ApiServerDeps) {
  const world = deps.world ?? createMockWorld();
  const uploads = blobUploadsSource(deps.blobs);
  return createYoga<Record<string, unknown>, SpurContext>({
    schema,
    graphqlEndpoint: '/graphql',
    healthCheckEndpoint: '/healthz',
    graphiql: !deps.production,
    landingPage: false,
    maskedErrors: { maskError: (error) => maskError(error) },
    context: async ({ request, params }) => {
      const session = await deps.authenticator.authenticate(request.headers);
      return createContext({
        principal: session.principal,
        clock: deps.clock,
        sources: { identity: session.identity, uploads },
        world,
        logger: deps.logger,
        operationName: params.operationName ?? null,
        ...(deps.auditWriter ? { auditWriter: deps.auditWriter } : {}),
      });
    },
    plugins: [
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
    ],
  });
}

export type ApiServer = ReturnType<typeof createApiServer>;
