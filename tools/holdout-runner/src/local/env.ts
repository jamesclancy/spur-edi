import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { createAwsS3ClientFactory, parseLocalStackEnv } from '@spur/adapters-aws';
import { createDbClient } from '@spur/db';
import type { LogSink } from '@spur/engine';
import { z } from 'zod';
import type { TargetName } from '../cli.ts';
import { UsageError } from '../manifest.ts';
import type { Target } from '../target.ts';
import { createLocalTarget } from './target.ts';
import { localTwinDrivers } from './twins/index.ts';
import { localWorkerStarter } from './worker.ts';

const envSchema = z.object({
  SPUR_HOLDOUT_API_URL: z.url().default('http://localhost:4000/graphql'),
  SPUR_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'A postgres:// URL'),
  SPUR_RUNTIME: z.literal('local', {
    error: 'The local target runs on pnpm dev (SPUR_RUNTIME=local)',
  }),
  /**
   * Root of the AS2 folder stub (WP-407), with the worker's default: the `as2` twin drops into
   * and reads from it, and the per-scenario worker gets the same folder (WP-314c).
   */
  SPUR_AS2_STUB_DIR: z
    .string()
    .min(1)
    .default('docker/as2-stub')
    .transform((dir) => resolve(dir)),
});

/** True when `dir` is a folder the runner can read and write. */
async function usableFolder(dir: string): Promise<boolean> {
  try {
    if (!(await stat(dir)).isDirectory()) return false;
    await access(dir, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
}

// The worker's logs go to stderr so the report on stdout stays clean; they carry ids, not payload.
const stderrLog: LogSink = {
  info: () => {},
  warn: (event, fields) =>
    process.stderr.write(`${JSON.stringify({ level: 'warn', event, ...fields })}\n`),
  error: (event, fields) =>
    process.stderr.write(`${JSON.stringify({ level: 'error', event, ...fields })}\n`),
};

/** The target of `--target`, configured from the environment (exit 2 when it cannot be). */
export async function localTargetFromEnv(
  name: TargetName,
  env: Record<string, string | undefined>,
): Promise<Target> {
  if (name === 'aws') {
    // SPEC-Q-287 point 5: the API has no tenant creation for staging yet; G6 work.
    throw new UsageError(
      '--target aws is not available yet (Q-287); staging runs are Gate G6 work',
    );
  }
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new UsageError(`Invalid environment for --target local: ${fields.join('; ')}`);
  }
  const stubRoot = parsed.data.SPUR_AS2_STUB_DIR;
  if (!(await usableFolder(stubRoot))) {
    // The variable only, never the path (section 17 reporting rule).
    throw new UsageError('SPUR_AS2_STUB_DIR is not a writable folder; create it or set another');
  }
  let stack: ReturnType<typeof parseLocalStackEnv>;
  try {
    stack = parseLocalStackEnv(env);
  } catch (error) {
    throw new UsageError(
      `Invalid environment for --target local: ${error instanceof Error ? error.message : 'the local stack'}`,
    );
  }
  const workerEnv = { ...env, SPUR_AS2_STUB_DIR: stubRoot };
  const s3 = createAwsS3ClientFactory();
  const db = createDbClient({
    connectionString: parsed.data.SPUR_DATABASE_URL,
    applicationName: 'spur-holdout',
  });
  const target = createLocalTarget({
    apiUrl: parsed.data.SPUR_HOLDOUT_API_URL,
    db: db.db,
    startWorker: localWorkerStarter({ env: workerEnv, db: db.db, log: stderrLog }),
    twins: localTwinDrivers({
      as2: { stubRoot },
      s3: {
        clientFactory: s3,
        stack: {
          region: stack.SPUR_AWS_REGION,
          endpoint: stack.SPUR_S3_ENDPOINT,
          forcePathStyle: stack.SPUR_S3_FORCE_PATH_STYLE,
          credentials: {
            accessKeyId: stack.SPUR_AWS_ACCESS_KEY_ID,
            secretAccessKey: stack.SPUR_AWS_SECRET_ACCESS_KEY,
          },
        },
      },
    }),
  });
  return {
    open: (setup) => target.open(setup),
    async close() {
      await target.close();
      s3.destroy();
      await db.close();
    },
  };
}
