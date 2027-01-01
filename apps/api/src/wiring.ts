import {
  type ChannelTester,
  createAwsAdapters,
  createAwsLambdaEventInvoke,
  createAwsLambdaInvoke,
  createCognitoIdentityProviderAdmin,
  createLambdaChannelTester,
  deploymentBucketsOf,
  parseAwsChannelEnv,
  uploadHeadersFor,
} from '@spur/adapters-aws';
import {
  createAdapters,
  type LocalAdapterSet,
  type Logger,
  MemoryIdentityProviderAdmin,
  OidcTokenVerifier,
  OidcUserinfoClient,
  SystemClock,
} from '@spur/adapters-local';
import { destinationPolicyFor, type HttpInHandler } from '@spur/channels';
import {
  connectionConfigFor,
  createAuditRepository,
  createDbClient,
  createIdentityProvidersRepository,
  createIdentityRepository,
  createMembersRepository,
  type DbClient,
} from '@spur/db';
import { rateLimitSettingsOf } from '@spur/domain';
import {
  createRunFunctions,
  maxFileBytesFrom,
  type ReceiveDeps,
  type RunFunctions,
} from '@spur/engine';
import type { IdentityProviderAdmin } from '@spur/ports';
import { dbAuditWriter } from './audit.ts';
import { createAuthenticator } from './auth.ts';
import { apiChannelClients, apiChannelRegistry } from './channel-registry.ts';
import { type ApiEnv, consoleUrlOf, parseApiEnv } from './config.ts';
import { createLocalApiAdapters, type LocalApiAdapterOptions } from './local-adapters.ts';
import { dbToolCallWriter } from './mcp-audit.ts';
import { loadPersistedDocumentSet } from './persisted-documents.ts';
import { type ReconcileResult, reconcileTenantProviders } from './provider-reconcile.ts';
import { createRateLimiter, type RateLimiter } from './rate-limit.ts';
import { type ApiServer, createApiServer } from './server.ts';
import {
  type ImportExecutor,
  type ImportRunner,
  inlineImportRunner,
  lambdaImportRunner,
} from './sources/bundle-import-runner.ts';
import { importExecutorFor, type RealSourcesDeps, realSources } from './sources/index.ts';
import { scheduleSyncFor } from './sources/schedules.ts';
import { databaseMfaPolicy } from './sources/tenant-settings.ts';
import { createSyncHandler } from './sync.ts';

export interface Api {
  env: ApiEnv;
  yoga: ApiServer;
  /** WP-405 `http-in` handler for the local server (Q-052 point 1). */
  inbound: HttpInHandler;
  /** The adapters the API runs on; a local worker in the same process consumes their queue. */
  adapters: LocalAdapterSet;
  /** The database pool, so the Lambda entry can check it and see refused logins (Q-692). */
  pool: DbClient['pool'];
  /**
   * REQ-API-014 over this runtime's tracking store; the REST entry points of WP-821 pass it to
   * `enforceRateLimit`.
   */
  rateLimiter: RateLimiter;
  /** WP-821 `/sync/{tenant}/{validate|translate}` (REQ-API-015), for both entry points. */
  sync: (request: Request) => Promise<Response>;
  close(): Promise<void>;
}

/** JSON lines on stdout (REQ-CON-008). */
export const stdoutLogger: Logger = {
  info: (message, data) => write('info', message, data),
  warn: (message, data) => write('warn', message, data),
  error: (message, data) => write('error', message, data),
};
/** One EMF JSON line per metric on stdout, as the worker writes them. */
const stdoutMetrics = (line: string): void => {
  process.stdout.write(`${line}\n`);
};

function write(level: string, message: string, data?: Record<string, unknown>) {
  process.stdout.write(`${JSON.stringify({ level, message, ...data })}\n`);
}

export interface BuildApiOptions {
  /**
   * Under `aws`, the connection test in the channel-subnet function (Q-725). Default: the
   * function named by `SPUR_CHANNEL_TEST_FUNCTION`, invoked with the Lambda client (Q-726).
   * Ignored under `local` and `memory`, where the test runs in this process.
   */
  channelTester?: ChannelTester;
}

/**
 * The `aws` connection test when neither a tester nor `SPUR_CHANNEL_TEST_FUNCTION` is given: it
 * never connects from the API (Q-725).
 */
const testsNotConfigured: ChannelTester = async () => ({
  ok: false,
  latencyMs: null,
  errorCode: 'CONFIG_INVALID',
  message: 'Connection tests are not configured on this server',
});

// Q-726: the Lambda client lives in @spur/adapters-aws only.
/**
 * Q-725, Q-726: under `aws` the connection test invokes the function named by
 * `SPUR_CHANNEL_TEST_FUNCTION` through the Lambda client of @spur/adapters-aws.
 */
function awsChannelTester(
  aws: { SPUR_AWS_REGION: string; SPUR_CHANNEL_TEST_FUNCTION?: string | undefined },
  logger: Logger,
): ChannelTester {
  if (aws.SPUR_CHANNEL_TEST_FUNCTION === undefined) return testsNotConfigured;
  return createLambdaChannelTester({
    functionName: aws.SPUR_CHANNEL_TEST_FUNCTION,
    invoke: createAwsLambdaInvoke({ region: aws.SPUR_AWS_REGION }),
    logger,
  });
}

/**
 * WP-720 (Q-750): under `aws` the import runs in the function named by `SPUR_IMPORT_FUNCTION`,
 * invoked asynchronously; without it, in this function before `applyConfigImport` answers, as
 * a Lambda may not run on after its response. Under `local` and `memory`, in this process after
 * the response.
 */
export function importRunnerFor(
  aws: { SPUR_AWS_REGION: string; SPUR_IMPORT_FUNCTION?: string | undefined } | undefined,
  logger: Logger,
): (execute: ImportExecutor) => ImportRunner {
  if (aws === undefined) return (execute) => inlineImportRunner(execute, { logger });
  const functionName = aws.SPUR_IMPORT_FUNCTION;
  if (functionName === undefined) {
    return (execute) => inlineImportRunner(execute, { wait: true, logger });
  }
  return () =>
    lambdaImportRunner({
      functionName,
      invoke: createAwsLambdaEventInvoke({ region: aws.SPUR_AWS_REGION }),
    });
}

/**
 * WP-809 (CR-091): tenant identity providers on the pool under `aws`, when the pool and the
 * console's app client are set; in memory under `local` and `memory`, where the mock OAuth server
 * stands in for every provider. Null refuses provider changes.
 */
export function identityProviderAdminFor(
  env: Pick<
    ApiEnv,
    'SPUR_RUNTIME' | 'SPUR_COGNITO_USER_POOL_ID' | 'SPUR_COGNITO_CONSOLE_CLIENT_ID'
  >,
  aws: { SPUR_AWS_REGION: string } | undefined,
  logger: Logger,
): IdentityProviderAdmin | null {
  if (aws === undefined) return new MemoryIdentityProviderAdmin();
  const userPoolId = env.SPUR_COGNITO_USER_POOL_ID;
  const clientId = env.SPUR_COGNITO_CONSOLE_CLIENT_ID;
  if (userPoolId === undefined || clientId === undefined) return null;
  return createCognitoIdentityProviderAdmin({
    region: aws.SPUR_AWS_REGION,
    userPoolId,
    clientId,
    logger,
  });
}

/** What the API and the `import` function build alike from the environment. */
function buildCore(
  source: Record<string, string | undefined>,
  logger: Logger,
  prebuilt: LocalAdapterSet | undefined,
  options: BuildApiOptions,
) {
  const env = parseApiEnv(source);
  // NFR-06 (WP-715): the worker's file cap, read by the same parser, for http-in and uploads. No
  // large-file cap: a file over it is refused, not sent to `large`. Q-875
  const maxFileBytes = maxFileBytesFrom(source);
  // R-08, REQ-SEC-004: under `aws` verified TLS only; checked before anything is built.
  const connection = connectionConfigFor(env.SPUR_RUNTIME, env.SPUR_DATABASE_URL);
  // The region, buckets and tagging the `aws` channel clients and uploads need (WP-604b).
  const aws = env.SPUR_RUNTIME === 'aws' ? parseAwsChannelEnv(source) : undefined;
  const adapters =
    prebuilt ??
    (env.SPUR_RUNTIME === 'aws'
      ? createAwsAdapters(source, { logger })
      : createAdapters(env.SPUR_RUNTIME, source, { logger }));
  const db = createDbClient({ ...connection, applicationName: 'spur-api' });
  // Q-289 point 2: only under `aws` does the API keep the poll schedules in step.
  const schedules = scheduleSyncFor(env.SPUR_RUNTIME, adapters);
  // REQ-SEC-012, CR-038: enforced under `aws`, off under `local` and `memory`.
  const destinations = destinationPolicyFor(env.SPUR_RUNTIME, env.SPUR_CHANNEL_ALLOWED_NETWORKS);
  // One registry for the channel sources and the run functions (Q-302 point 1).
  // Q-666: `s3` and `as2` get the clients of this runtime's worker.
  const channelRegistry = apiChannelRegistry({
    clock: adapters.clock,
    localdir: env.SPUR_ENV !== 'production',
    destinations,
    ...apiChannelClients(env.SPUR_RUNTIME, {
      as2StubRoot: env.SPUR_AS2_STUB_DIR,
      adapters,
      logger,
      ...(aws === undefined
        ? {}
        : {
            aws: {
              region: aws.SPUR_AWS_REGION,
              payloadBucket: aws.SPUR_S3_BUCKET,
              deploymentBuckets: deploymentBucketsOf(aws),
              transferEnabled: aws.SPUR_TRANSFER_ENABLED,
            },
          }),
    }),
  });
  // One set of run functions for the monitoring actions and `http-in` (WP-405c).
  const engine = {
    adapters,
    channels: channelRegistry,
    log: logger,
    metrics: stdoutMetrics,
    maxFileBytes,
  };
  const runs = createRunFunctions(engine);
  // WP-502: partners and channels; WP-503: grammars, mappings and code lists; WP-505: members,
  // keys, audit and counters; WP-522: config bundles; WP-504: artifacts, runs and stats.
  const sources: RealSourcesDeps = {
    db: db.db,
    tracking: adapters.tracking,
    blobs: adapters.blobs,
    search: adapters.search,
    snapshots: adapters.configSnapshots,
    clock: adapters.clock,
    sourceEnv: env.SPUR_ENV,
    secrets: adapters.secrets,
    // WP-804: invitation emails through the runtime's Mailer, with links to this console.
    mailer: adapters.mailer,
    consoleUrl: consoleUrlOf(env),
    // WP-809: tenant identity providers through the port (CR-091).
    identityProviders: identityProviderAdminFor(env, aws, logger),
    // WP-810 AC6: the local stack verifies `.test` domains without DNS; never under `aws`.
    stubTestDomains: env.SPUR_RUNTIME !== 'aws',
    // CR-042: under `aws` an alert webhook URL must be https.
    httpsWebhooksOnly: env.SPUR_RUNTIME === 'aws',
    channelRegistry,
    destinations,
    egressAddresses: env.SPUR_EGRESS_ADDRESSES,
    // Q-704 and Q-725: under `aws`, no deployment bucket for `s3`, and the test runs elsewhere.
    ...(aws === undefined
      ? {}
      : {
          deploymentBuckets: deploymentBucketsOf(aws),
          channelTester: options.channelTester ?? awsChannelTester(aws, logger),
        }),
    ...(schedules === undefined ? {} : { schedules }),
    logger,
    // WP-504b: the monitoring actions start runs through the WP-309 run functions.
    engine: { ...engine, runs },
    importRunner: importRunnerFor(aws, logger),
  };
  return { env, aws, adapters, db, engine, runs, sources };
}

/**
 * Builds the API from the environment: adapters by `SPUR_RUNTIME` (REQ-ARC-002), the database
 * identity, audit and admin repositories, the OIDC verifier and userinfo client, the persisted-document manifests
 * and the Yoga instance.
 */
export function buildApi(
  source: Record<string, string | undefined>,
  logger: Logger = stdoutLogger,
  /**
   * Built by the caller, as `startLocalApi` does; default `createAwsAdapters` under `aws` and
   * `createAdapters` otherwise (WP-604b deliverable 3).
   */
  prebuilt?: LocalAdapterSet,
  options: BuildApiOptions = {},
): Api {
  const { env, aws, adapters, db, engine, runs, sources } = buildCore(
    source,
    logger,
    prebuilt,
    options,
  );
  const repo = createIdentityRepository(db.db);
  const audit = createAuditRepository(db.db);
  const verifier = new OidcTokenVerifier({
    issuer: env.SPUR_OIDC_ISSUER,
    audience: env.SPUR_OIDC_AUDIENCE,
    // Q-1059: tokens of the MCP app client (Cognito: `client_id`, no `aud`) are accepted too, and
    // mcpRequestOf marks them as MCP requests (CR-094).
    mcpClientIds: env.SPUR_MCP_CLIENT_IDS,
    ...(env.SPUR_OIDC_JWKS_URI ? { jwksUri: env.SPUR_OIDC_JWKS_URI } : {}),
    clock: adapters.clock,
  });
  // CR-039, REQ-SEC-013: a user's email comes only from userinfo, and only when verified.
  const userinfo = new OidcUserinfoClient({
    issuer: env.SPUR_OIDC_ISSUER,
    ...(env.SPUR_OIDC_USERINFO_URI ? { userinfoUri: env.SPUR_OIDC_USERINFO_URI } : {}),
  });
  // REQ-API-014, Q-960: the memory store under `memory`, DynamoDB under `local` and `aws`.
  const rateLimiter = createRateLimiter({
    tracking: adapters.tracking,
    clock: adapters.clock,
    limits: rateLimitSettingsOf(env),
    logger,
    metrics: stdoutMetrics,
  });
  // REQ-API-006: the app manifests and the MCP server's, whose hashes are recorded (WP-816).
  const trusted = loadPersistedDocumentSet(
    env.SPUR_PERSISTED_DOCUMENTS,
    env.SPUR_MCP_PERSISTED_DOCUMENTS,
  );
  const identityProvidersRepo = createIdentityProvidersRepository(db.db);
  const authenticator = createAuthenticator({
    verifier,
    repo,
    clock: adapters.clock,
    userinfo,
    profiles: createMembersRepository(db.db),
    // CR-041: read per request from the tenant's own row.
    mfaPolicy: databaseMfaPolicy(db.db),
    // WP-810, SPEC-Q-1077: the email a tenant provider asserts must be of its own domain.
    providerForDomain: (domain) => identityProvidersRepo.providerForDomain(domain),
    logger,
  });
  const mcpClientIds = new Set(env.SPUR_MCP_CLIENT_IDS);
  const yoga = createApiServer({
    rateLimiter,
    authenticator,
    clock: adapters.clock,
    production: env.SPUR_ENV === 'production',
    persistedDocuments: trusted.documents,
    mcpDocuments: trusted.mcp,
    // CR-094: tokens of these OAuth clients are MCP requests (the hosted server's, WP-819).
    mcpClientIds,
    limits: { maxCost: env.SPUR_API_MAX_COST },
    blobs: adapters.blobs,
    // Q-716: with retention tagging on, the console must also send the staging tag header.
    ...(aws?.SPUR_S3_RETENTION_TAGS ? { uploadHeaders: uploadHeadersFor(true) } : {}),
    auditWriter: dbAuditWriter(audit),
    toolCallWriter: dbToolCallWriter(audit, adapters.clock),
    sources: realSources(sources),
    logger,
    // Adapters were constructed above, so readiness is the database answering.
    ready: async () => {
      await repo.ping();
      return true;
    },
  });
  const inbound = createInboundHandler({ ...engine, runs });
  // REQ-API-015: the snapshot and the sandbox only; every write goes to the call's own stores.
  const sync = createSyncHandler({
    authenticator,
    rateLimiter,
    snapshots: adapters.configSnapshots,
    scripts: adapters.scripts,
    channels: engine.channels,
    clock: adapters.clock,
    logger,
    metrics: stdoutMetrics,
    mcpClientIds,
  });
  return {
    env,
    yoga,
    inbound,
    adapters,
    pool: db.pool,
    rateLimiter,
    sync,
    close: () => db.close(),
  };
}

/** The `import` function's work (WP-720): one import job over the API's stores. */
export interface ImportWorker {
  runImport: ImportExecutor;
  /** The database pool, so the entry can check it at start. */
  pool: DbClient['pool'];
  close(): Promise<void>;
}

/**
 * Builds the `import` function's worker from the API's environment (WP-720 deliverable 2,
 * Q-750): the same adapters, database access, channel registry and destination policy as the
 * API, without the GraphQL server.
 */
export function buildImportWorker(
  source: Record<string, string | undefined>,
  logger: Logger = stdoutLogger,
  prebuilt?: LocalAdapterSet,
): ImportWorker {
  const { db, sources } = buildCore(source, logger, prebuilt, {});
  return { runImport: importExecutorFor(sources), pool: db.pool, close: () => db.close() };
}

/** The `provider-reconcile` function's work (WP-810b): one reconcile per event. */
export interface ReconcileWorker {
  reconcile(): Promise<ReconcileResult>;
  /** The database pool, so the entry can check it at start. */
  pool: DbClient['pool'];
  close(): Promise<void>;
}

/**
 * Builds the `provider-reconcile` function's worker (WP-810b, Q-1067c): the API's database role
 * with verified TLS and the Cognito adapter on the console app client. `aws` only: no reconcile
 * runs under `local` or `memory`, where nothing resets the memory adapter's list.
 */
export function buildReconcileWorker(
  config: { databaseUrl: string; region: string; userPoolId: string; clientId: string },
  logger: Logger = stdoutLogger,
  admin: IdentityProviderAdmin = createCognitoIdentityProviderAdmin({
    region: config.region,
    userPoolId: config.userPoolId,
    clientId: config.clientId,
    logger,
  }),
): ReconcileWorker {
  const connection = connectionConfigFor('aws', config.databaseUrl);
  const db = createDbClient({ ...connection, applicationName: 'spur-provider-reconcile' });
  const clock = new SystemClock();
  return {
    reconcile: () => reconcileTenantProviders({ db: db.db, admin, logger, clock }),
    pool: db.pool,
    close: () => db.close(),
  };
}

/**
 * The API of the local process (`pnpm dev`, `pnpm dev:lite`): the `local` or `memory` adapter set
 * with the in-process indexer on its tracking store (WP-310). `aws` is the Lambda entry's.
 */
export async function startLocalApi(
  source: Record<string, string | undefined>,
  logger: Logger = stdoutLogger,
  /** `clock` (CR-037 decision point 2): the local adapters' clock, for in-process callers. */
  options: LocalApiAdapterOptions = {},
): Promise<Api> {
  const env = parseApiEnv(source);
  if (env.SPUR_RUNTIME === 'aws') return buildApi(source, logger);
  const local = await createLocalApiAdapters(env.SPUR_RUNTIME, source, logger, options);
  const api = buildApi(source, logger, local.adapters);
  return {
    ...api,
    async close() {
      await api.close();
      await local.close();
    },
  };
}

/**
 * The WP-405 `http-in` handler over the local adapters (REQ-API-010, Q-052 point 1). It
 * authenticates each call itself; the API server passes the request through unchanged. Each
 * request gets an event run, and the engine's receive sink (WP-302) stores the file and sends its
 * job to the adapters' queue, which the local worker consumes (WP-405c, section 8 "Event").
 */
export function createInboundHandler(
  engine: ReceiveDeps & { runs?: RunFunctions | undefined },
): HttpInHandler {
  return (engine.runs ?? createRunFunctions(engine)).httpInHandler();
}
