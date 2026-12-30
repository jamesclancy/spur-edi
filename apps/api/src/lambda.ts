// The `api` Lambda entry behind the API Gateway HTTP API (WP-602b, REQ-ARC-005): the same Yoga
// instance as the local server, with `/graphql`, `/healthz` and `/readyz`, and the synchronous
// `POST /sync/{tenant}/{validate|translate}` endpoints (WP-821).
import {
  type DatabaseUrlOptions,
  invalidateDatabaseUrl,
  isDatabaseAuthFailure,
  openWithDatabaseSecret,
  parseAwsAdapterEnv,
} from '@spur/adapters-aws';
import { type Logger, SystemClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { z } from 'zod';
import {
  type HttpApiEventV2,
  type HttpApiResultV2,
  lambdaHandler,
  originSecretFromEnv,
  requireOrigin,
} from './lambda-adapter.ts';
import { type Api, buildApi, stdoutLogger } from './wiring.ts';

/** The variables that say where the database is, instead of `SPUR_DATABASE_URL` (Q-692). */
export const databaseEnvSchema = z.object({
  /** The application role's secret (`spur/<env>/db/app`), read once per container. */
  SPUR_DATABASE_SECRET_ARN: z.string().regex(/^arn:aws[a-z-]*:secretsmanager:/, 'Not a secret ARN'),
  /** The RDS Proxy endpoint: the API never connects to the cluster itself (section 4). */
  SPUR_DATABASE_HOST: z.string().min(1).max(253),
  /**
   * Optional CA bundle for the server certificate, as `sslrootcert` (P6 note 2); WP-606 ships
   * the RDS bundle. Without it Node's own trust store verifies the proxy.
   */
  SPUR_DATABASE_CA_FILE: z.string().startsWith('/').optional(),
});

export interface ApiLambdaOptions {
  logger?: Logger;
  /** Builds the API from the environment plus the database URL; default `buildApi`. */
  build?: (source: Record<string, string | undefined>, logger: Logger) => Api;
  /** The Secrets Manager client that reads the database secret; default the SDK's. */
  secrets?: DatabaseUrlOptions['client'];
  /** Proves the new pool can log in, so a refused login is seen at start; default one query. */
  check?: (api: Api) => Promise<void>;
  /** The CloudFront origin secret (Q-694); default read through the Lambda extension. */
  originSecret?: () => Promise<string>;
  /** Time for the `/readyz` failure cache; default the system clock. */
  clock?: { now(): Date };
}

/**
 * After a failed open, `/readyz` answers 503 from memory for this long, so repeated readiness
 * probes do not each read the secret and dial the database.
 */
export const READYZ_FAILURE_CACHE_MS = 5_000;

/** A failure's code or name for the log line; never its message, which could quote a value. */
const errorCodeOf = (error: unknown): string => {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return typeof code === 'string' ? code : typeof name === 'string' ? name : 'unknown';
};

const selectOne = async (api: Api): Promise<void> => {
  await api.pool.query('select 1');
};

type ConnectCallback = (error: Error | undefined, ...rest: unknown[]) => void;

/**
 * Calls `onRefused` when the pool's database refuses a login (28P01, 28000), as after a password
 * rotation. node-postgres reports a failed connect only to its caller, so `connect` is wrapped;
 * the pool's queries go through it too.
 */
function watchRefusedLogins(pool: Api['pool'], onRefused: () => void): void {
  const connect = pool.connect.bind(pool) as (callback?: ConnectCallback) => unknown;
  const seen = (error: unknown) => {
    if (isDatabaseAuthFailure(error)) onRefused();
  };
  const wrapped = (callback?: ConnectCallback) => {
    if (typeof callback === 'function') {
      return connect((error, ...rest) => {
        if (error) seen(error);
        callback(error, ...rest);
      });
    }
    return (connect() as Promise<unknown>).catch((error: unknown) => {
      seen(error);
      throw error;
    });
  };
  pool.connect = wrapped as Api['pool']['connect'];
}

/**
 * The `api` handler for one environment (WP-602b deliverable 4). At start it checks the `aws`
 * environment (an `AWS_ENDPOINT_URL*` override is refused before any secret is read) and the
 * database variables. On the first request it reads the application secret, builds the URL in
 * memory (`databaseUrlFromSecret`, through RDS Proxy with `sslmode=verify-full`), builds the API,
 * whose `connectionConfigFor` checks TLS again, and logs in once. `/healthz` is answered without
 * any of that; `/readyz` is 503 while the open fails, and every later request tries again. The
 * URL is never logged and never written to the environment (Q-692). When the open pool's login
 * is refused later, the cached URL is dropped and the API rebuilt once with the secret read
 * again.
 */
export function createApiLambda(
  source: Record<string, string | undefined>,
  options: ApiLambdaOptions = {},
): (event: HttpApiEventV2) => Promise<HttpApiResultV2> {
  const aws = parseAwsAdapterEnv(source);
  if (source.SPUR_DATABASE_URL !== undefined) {
    // Q-692: the URL holds the password; under `aws` it comes from the secret only.
    throw new SpurError('CONFIG_INVALID', 'SPUR_DATABASE_URL is not allowed in the api function', {
      details: { variable: 'SPUR_DATABASE_URL' },
    });
  }
  const parsed = databaseEnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid api environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  const { SPUR_DATABASE_SECRET_ARN: secretArn, SPUR_DATABASE_HOST: host } = parsed.data;
  const logger = options.logger ?? stdoutLogger;
  const build = options.build ?? buildApi;
  const check = options.check ?? selectOne;
  const originSecret = options.originSecret ?? originSecretFromEnv(source);
  const clock = options.clock ?? new SystemClock();
  let readyzFailedAt: number | undefined;
  const urlOptions: DatabaseUrlOptions = {
    region: aws.SPUR_AWS_REGION,
    logger,
    ...(options.secrets === undefined ? {} : { client: options.secrets }),
    ...(parsed.data.SPUR_DATABASE_CA_FILE === undefined
      ? {}
      : { sslRootCert: parsed.data.SPUR_DATABASE_CA_FILE }),
  };

  let current: Promise<Api> | undefined;
  let refused = false;
  const open = () =>
    openWithDatabaseSecret(
      secretArn,
      host,
      async (url) => {
        // A copy of the environment: the URL never reaches process.env.
        const api = build({ ...source, SPUR_DATABASE_URL: url }, logger);
        try {
          await check(api);
        } catch (error) {
          await api.close().catch(() => undefined);
          throw error;
        }
        watchRefusedLogins(api.pool, () => {
          refused = true;
        });
        return api;
      },
      urlOptions,
    );
  const ready = (): Promise<Api> => {
    if (current === undefined) {
      const opening = open();
      current = opening;
      opening.catch(() => {
        if (current === opening) current = undefined;
      });
    }
    return current;
  };

  const handle = lambdaHandler(async (request) => {
    const { pathname } = new URL(request.url);
    // REQ-API-010: liveness needs neither the secret nor the database.
    if (pathname === '/healthz') return new Response(null, { status: 200 });
    const now = clock.now().getTime();
    if (
      pathname === '/readyz' &&
      readyzFailedAt !== undefined &&
      now - readyzFailedAt < READYZ_FAILURE_CACHE_MS
    ) {
      return new Response(null, { status: 503 });
    }
    let api: Api;
    try {
      api = await ready();
    } catch (error) {
      if (pathname !== '/readyz') throw error;
      // Not ready while the secret or the pool cannot be opened; requests after the short
      // failure cache try again. The log line carries the error code only.
      readyzFailedAt = now;
      logger.warn('database.open_failed', { code: errorCodeOf(error) });
      return new Response(null, { status: 503 });
    }
    readyzFailedAt = undefined;
    try {
      // REQ-API-015 (WP-821): the synchronous endpoints authenticate and limit themselves.
      if (pathname.startsWith('/sync/')) return await api.sync(request);
      return await api.yoga.fetch(request);
    } finally {
      if (refused) {
        // Q-692: a rotated password. The next request opens a new pool with the secret read again.
        refused = false;
        logger.warn('database.login_refused', { secretArn, host });
        invalidateDatabaseUrl(secretArn, host, urlOptions);
        current = undefined;
        await api.close().catch(() => undefined);
      }
    }
  });
  // WP-603 AC6, Q-694: only requests CloudFront forwarded (with its WAF in front) are served.
  return requireOrigin(handle, {
    secret: originSecret,
    onUnavailable: (code) => logger.warn('origin.secret_unavailable', { code }),
  });
}

let entry: ((event: HttpApiEventV2) => Promise<HttpApiResultV2>) | undefined;

/** The Lambda handler: built from `process.env` on the first invocation of the container. */
export const handler = (event: HttpApiEventV2): Promise<HttpApiResultV2> => {
  entry ??= createApiLambda(process.env);
  return entry(event);
};
