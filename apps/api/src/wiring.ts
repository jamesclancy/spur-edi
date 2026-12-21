import {
  createAdapters,
  type LocalAdapterSet,
  type Logger,
  OidcTokenVerifier,
} from '@spur/adapters-local';
import { createHttpInHandler, type HttpInHandler } from '@spur/channels';
import { createReferenceSink } from '@spur/channels/testing';
import { createDbClient, createIdentityRepository } from '@spur/db';
import { createAuthenticator } from './auth.ts';
import { type ApiEnv, parseApiEnv } from './config.ts';
import { type ApiServer, createApiServer } from './server.ts';

export interface Api {
  env: ApiEnv;
  yoga: ApiServer;
  /** WP-405 `http-in` handler for the local server (Q-052 point 1). */
  inbound: HttpInHandler;
  close(): Promise<void>;
}

/** JSON lines on stdout (REQ-CON-008). */
export const stdoutLogger: Logger = {
  info: (message, data) => write('info', message, data),
  warn: (message, data) => write('warn', message, data),
  error: (message, data) => write('error', message, data),
};
function write(level: string, message: string, data?: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify({ level, message, ...data })}\n`);
}

/**
 * Builds the API from the environment: adapters by `SPUR_RUNTIME` (REQ-ARC-002), the database
 * identity repository, the OIDC verifier and the Yoga instance.
 */
export function buildApi(
  source: Record<string, string | undefined>,
  logger: Logger = stdoutLogger,
): Api {
  const env = parseApiEnv(source);
  const adapters = createAdapters(env.SPUR_RUNTIME, source, { logger });
  const db = createDbClient({
    connectionString: env.SPUR_DATABASE_URL,
    applicationName: 'spur-api',
  });
  const repo = createIdentityRepository(db.db);
  const verifier = new OidcTokenVerifier({
    issuer: env.SPUR_OIDC_ISSUER,
    audience: env.SPUR_OIDC_AUDIENCE,
    ...(env.SPUR_OIDC_JWKS_URI ? { jwksUri: env.SPUR_OIDC_JWKS_URI } : {}),
    clock: adapters.clock,
  });
  const yoga = createApiServer({
    authenticator: createAuthenticator({ verifier, repo, clock: adapters.clock }),
    clock: adapters.clock,
    production: env.SPUR_ENV === 'production',
    logger,
    // Adapters were constructed above, so readiness is the database answering.
    ready: async () => {
      await repo.ping();
      return true;
    },
  });
  const inbound = createInboundHandler(adapters, logger);
  return { env, yoga, inbound, close: () => db.close() };
}

/**
 * The WP-405 `http-in` handler over the local adapters (REQ-API-010, Q-052 point 1). It
 * authenticates each call itself; the API server passes the request through unchanged.
 */
export function createInboundHandler(adapters: LocalAdapterSet, logger: Logger): HttpInHandler {
  return createHttpInHandler({
    config: adapters.configSnapshots,
    secrets: adapters.secrets,
    // The engine's receive sink (WP-302) replaces the reference sink when it lands.
    sink: createReferenceSink(adapters),
    tracking: adapters.tracking,
    blobs: adapters.blobs,
    clock: adapters.clock,
    logger,
  });
}
