import { createDbClient } from '@spur/db';
import type { LogSink } from '@spur/engine';
import { z } from 'zod';
import type { TargetName } from '../cli.ts';
import { UsageError } from '../manifest.ts';
import type { Target } from '../target.ts';
import { createLocalTarget } from './target.ts';
import { localWorkerStarter } from './worker.ts';

const envSchema = z.object({
  SPUR_HOLDOUT_API_URL: z.url().default('http://localhost:4000/graphql'),
  SPUR_DATABASE_URL: z.string().regex(/^postgres(ql)?:\/\//, 'A postgres:// URL'),
  SPUR_RUNTIME: z.literal('local', {
    error: 'The local target runs on pnpm dev (SPUR_RUNTIME=local)',
  }),
});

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
  const db = createDbClient({
    connectionString: parsed.data.SPUR_DATABASE_URL,
    applicationName: 'spur-holdout',
  });
  const target = createLocalTarget({
    apiUrl: parsed.data.SPUR_HOLDOUT_API_URL,
    db: db.db,
    startWorker: localWorkerStarter({ env, db: db.db, log: stderrLog }),
  });
  return {
    open: (setup) => target.open(setup),
    async close() {
      await target.close();
      await db.close();
    },
  };
}
