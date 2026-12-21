import type { Logger } from '@spur/adapters-local';
import {
  createContext,
  createMockWorld,
  maskError,
  type SpurContext,
  schema,
  type World,
} from '@spur/graphql';
import type { Clock } from '@spur/ports';
import { getOperationAST } from 'graphql';
import { createYoga, type Plugin, useReadinessCheck } from 'graphql-yoga';
import type { Authenticator } from './auth.ts';

export interface ApiServerDeps {
  authenticator: Authenticator;
  clock: Clock;
  /** `SPUR_ENV=production` turns GraphiQL off (REQ-API-006). */
  production: boolean;
  /** Postgres reachable and adapters constructed (`/readyz`); a throw counts as not ready. */
  ready: () => Promise<boolean>;
  logger: Logger;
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
 * code. Never variables, payloads, tokens or secrets.
 */
function useOperationLog(logger: Logger, clock: Clock): Plugin<SpurContext> {
  return {
    onExecute({ args }) {
      const started = clock.now().getTime();
      return {
        onExecuteDone({ result }) {
          logger.info('graphql operation', {
            tenantId: args.contextValue.principal.tenantId,
            operationName: getOperationAST(args.document, args.operationName)?.name?.value ?? null,
            durationMs: clock.now().getTime() - started,
            errorCode: errorCodeOf(result),
          });
        },
      };
    },
  };
}

/**
 * The GraphQL Yoga instance every entry point serves (REQ-ARC-005): authentication and tenant
 * scope per request, scope-auth, error masking (REQ-API-004), `/healthz` and `/readyz`.
 */
export function createApiServer(deps: ApiServerDeps) {
  const world = deps.world ?? createMockWorld();
  return createYoga<Record<string, unknown>, SpurContext>({
    schema,
    graphqlEndpoint: '/graphql',
    healthCheckEndpoint: '/healthz',
    graphiql: !deps.production,
    landingPage: false,
    maskedErrors: { maskError: (error) => maskError(error) },
    context: async ({ request }) => {
      const session = await deps.authenticator.authenticate(request.headers);
      return createContext({
        principal: session.principal,
        clock: deps.clock,
        sources: { identity: session.identity },
        world,
      });
    },
    plugins: [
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
