import { resolve } from 'node:path';
import { SEED_IDS } from '@spur/db';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

const concurrency = (fallback: number) => z.coerce.number().int().min(1).max(10).default(fallback);
const ms = (fallback: number) =>
  z.coerce.number().int().positive().max(3_600_000).default(fallback);

/**
 * Environment of the local worker (WP-310), validated at the boundary (REQ-CON-003). The adapter
 * variables are read by the adapter sets themselves.
 */
export const localWorkerEnvSchema = z.object({
  /** `local` is `pnpm dev` (the compose stack), `memory` is `pnpm dev:lite` (REQ-ARC-002). */
  SPUR_RUNTIME: z.enum(['local', 'memory']),
  /**
   * Jobs of one batch handled at the same time, per queue. SPEC-Q-247: about 80 MB per script
   * session, so process stays low to fit a laptop.
   */
  SPUR_WORKER_INGEST_CONCURRENCY: concurrency(2),
  SPUR_WORKER_PROCESS_CONCURRENCY: concurrency(2),
  SPUR_WORKER_FLUSH_CONCURRENCY: concurrency(1),
  SPUR_WORKER_DELIVER_CONCURRENCY: concurrency(4),
  /** The `large` queue (CR-044): one file of up to 2 GiB per job, so one at a time by default. */
  SPUR_WORKER_LARGE_CONCURRENCY: concurrency(1),
  /** Comma-separated tenant ids whose event sources the worker starts; default the seeded ones. */
  SPUR_WORKER_TENANTS: z
    .string()
    .default(Object.values(SEED_IDS.tenants).join(','))
    .transform((v) =>
      v
        .split(',')
        .map((t) => t.trim().toLowerCase())
        .filter((t) => t !== ''),
    )
    .pipe(z.array(z.uuid()).min(1)),
  /**
   * Connection as spur_app. Under `memory` the worker compiles its tenants' snapshots from it at
   * start, because a memory snapshot store is not shared with the API process.
   */
  SPUR_DATABASE_URL: z
    .string()
    .regex(/^postgres(ql)?:\/\//, 'A postgres:// URL')
    .optional(),
  /** A watched file is received once it has not changed for this long. */
  SPUR_WATCH_STABLE_MS: ms(1_000),
  /** Full rescan of every watched folder, behind the file system events. */
  SPUR_WATCH_RESCAN_MS: ms(30_000),
  /** How often the worker looks for a new snapshot and applies its poll schedules (WP-858). */
  SPUR_SCHEDULE_SYNC_MS: ms(5_000),
  /** How often the `s3` inbox twin lists the inbox prefixes (local runtime only). */
  SPUR_S3_INBOX_POLL_MS: ms(2_000),
  /**
   * Root of the AS2 folder stub (WP-407), shared with the partner simulator: absolute, or relative
   * to the working directory. `pnpm dev` sets it to the checkout's `docker/as2-stub`.
   */
  SPUR_AS2_STUB_DIR: z
    .string()
    .min(1)
    .default('docker/as2-stub')
    .transform((dir) => resolve(dir)),
  /**
   * Lowers the queued safety net's age limit for local runs and tests (CR-035 Decision 1), in
   * seconds; unset means `STALE_QUEUED_SECONDS`. The `aws` Lambda entry never reads it.
   */
  SPUR_STALE_QUEUED_SECONDS: z.coerce.number().int().positive().optional(),
});
export type LocalWorkerEnv = z.infer<typeof localWorkerEnvSchema>;

export function parseLocalWorkerEnv(env: Record<string, string | undefined>): LocalWorkerEnv {
  const parsed = localWorkerEnvSchema.safeParse(env);
  if (!parsed.success) {
    // Paths and messages only: an env value can be a secret.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid worker environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  return parsed.data;
}
