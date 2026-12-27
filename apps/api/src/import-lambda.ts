// The `import` Lambda entry (WP-720 deliverable 2, Q-750): runs one config bundle import that
// `applyConfigImport` accepted and invoked asynchronously. It loads the staged upload, recompiles
// the mappings, applies the bundle and completes the run, in the application subnets with the
// API's database access through RDS Proxy (section 4: only the API and `migrate` reach Aurora;
// this function is the API's).
import {
  createAwsAdapters,
  type DatabaseUrlOptions,
  openWithDatabaseSecret,
  parseAwsAdapterEnv,
} from '@spur/adapters-aws';
import { type Logger, SystemClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { databaseEnvSchema } from './lambda.ts';
import { errorCodeOf, failImportRun, parseImportJob } from './sources/bundle-import-runner.ts';
import { buildImportWorker, type ImportWorker, stdoutLogger } from './wiring.ts';

export interface ImportLambdaOptions {
  logger?: Logger;
  /** Builds the worker from the environment plus the database URL; default `buildImportWorker`. */
  build?: (source: Record<string, string | undefined>, logger: Logger) => ImportWorker;
  /** The Secrets Manager client that reads the database secret; default the SDK's. */
  secrets?: DatabaseUrlOptions['client'];
  /** Proves the new pool can log in; default one query. */
  check?: (worker: ImportWorker) => Promise<void>;
  /**
   * Ends the run as `error` when the worker cannot be opened; default through the `aws`
   * tracking store, which needs no database.
   */
  failRun?: (tenantId: string, runId: string) => Promise<void>;
}

const selectOne = async (worker: ImportWorker): Promise<void> => {
  await worker.pool.query('select 1');
};

/**
 * The `import` handler for one environment. At start it checks the `aws` environment and the
 * database variables, as the `api` entry does; the first event reads the application secret and
 * opens the pool (Q-692), later events reuse it. Each event is one validated job (REQ-CON-003).
 * When the database cannot be opened, the job's run ends `error`, so `spur config push` stops
 * waiting, and the event fails.
 */
export function createImportLambda(
  source: Record<string, string | undefined>,
  options: ImportLambdaOptions = {},
): (event: unknown) => Promise<void> {
  const aws = parseAwsAdapterEnv(source);
  if (source.SPUR_DATABASE_URL !== undefined) {
    // Q-692: the URL holds the password; under `aws` it comes from the secret only.
    throw new SpurError(
      'CONFIG_INVALID',
      'SPUR_DATABASE_URL is not allowed in the import function',
      { details: { variable: 'SPUR_DATABASE_URL' } },
    );
  }
  const parsed = databaseEnvSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid import environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  const { SPUR_DATABASE_SECRET_ARN: secretArn, SPUR_DATABASE_HOST: host } = parsed.data;
  const logger = options.logger ?? stdoutLogger;
  const build = options.build ?? ((env, log) => buildImportWorker(env, log));
  const check = options.check ?? selectOne;
  const failRun =
    options.failRun ??
    ((tenantId: string, runId: string) =>
      failImportRun(
        createAwsAdapters(source, { logger }).tracking,
        new SystemClock(),
        tenantId,
        runId,
      ));
  const urlOptions: DatabaseUrlOptions = {
    region: aws.SPUR_AWS_REGION,
    logger,
    ...(options.secrets === undefined ? {} : { client: options.secrets }),
    ...(parsed.data.SPUR_DATABASE_CA_FILE === undefined
      ? {}
      : { sslRootCert: parsed.data.SPUR_DATABASE_CA_FILE }),
  };

  let current: Promise<ImportWorker> | undefined;
  const ready = (): Promise<ImportWorker> => {
    if (current === undefined) {
      const opening = openWithDatabaseSecret(
        secretArn,
        host,
        async (url) => {
          // A copy of the environment: the URL never reaches process.env.
          const worker = build({ ...source, SPUR_DATABASE_URL: url }, logger);
          try {
            await check(worker);
          } catch (error) {
            await worker.close().catch(() => undefined);
            throw error;
          }
          return worker;
        },
        urlOptions,
      );
      current = opening;
      opening.catch(() => {
        if (current === opening) current = undefined;
      });
    }
    return current;
  };

  return async (event) => {
    const job = parseImportJob(event);
    let worker: ImportWorker;
    try {
      worker = await ready();
    } catch (error) {
      logger.error('bundle_import.open_failed', { runId: job.runId, code: errorCodeOf(error) });
      await failRun(job.tenantId, job.runId).catch(() => undefined);
      throw error;
    }
    await worker.runImport(job);
  };
}

let entry: ((event: unknown) => Promise<void>) | undefined;

/** The Lambda handler: built from `process.env` on the first invocation of the container. */
export const handler = (event: unknown): Promise<void> => {
  entry ??= createImportLambda(process.env);
  return entry(event);
};
