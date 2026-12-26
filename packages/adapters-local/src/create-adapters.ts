import { SpurError } from '@spur/domain';
import type { AdapterSet, Clock, Runtime } from '@spur/ports';
import { createQuickJsRuntime } from '@spur/script-runtime';
import { z } from 'zod';
import { MemoryBlobStore } from './blob-memory.ts';
import { SystemClock } from './clock.ts';
import { MemoryConfigSnapshots } from './config-memory.ts';
import { type Logger, silentLogger } from './logger.ts';
import { MemoryMailer } from './mail-memory.ts';
import { MemoryJobQueue } from './queue-memory.ts';
import { MemoryScheduleStore } from './schedule.ts';
import { MemorySearchIndex } from './search-memory.ts';
import { MemorySecretStore } from './secrets.ts';
import { StaticTokenVerifier, staticTokensSchema } from './token-static.ts';
import { createMemoryTrackingStore, type TrackingChangeRecord } from './tracking-memory.ts';

/** Every port (REQ-ARC-002); `memory` builds all of them. */
export type LocalAdapterSet = AdapterSet;

const positiveInt = z.coerce.number().int().positive();

/** Environment read by createAdapters, validated at the boundary (REQ-CON-003). */
export const adapterEnvSchema = z.object({
  SPUR_RUNTIME: z.enum(['aws', 'local', 'memory']).optional(),
  SPUR_BLOB_DIR: z.string().min(1).default('.data/blobs'),
  SPUR_SECRETS_FILE: z.string().min(1).default('.env.local'),
  SPUR_PRESIGN_BASE_URL: z.url().default('http://localhost:4000/blobs'),
  SPUR_QUEUE_VISIBILITY_SECONDS: positiveInt.max(43_200).default(30),
  SPUR_QUEUE_POLL_MS: positiveInt.max(60_000).default(10),
  /** JSON object of bearer token to principal, for StaticTokenVerifier. */
  SPUR_STATIC_TOKENS: z
    .string()
    .default('{}')
    .transform((text, ctx) => {
      try {
        return JSON.parse(text) as unknown;
      } catch {
        ctx.addIssue({ code: 'custom', message: 'must be a JSON object' });
        return z.NEVER;
      }
    })
    .pipe(staticTokensSchema),
});
export type AdapterEnv = z.infer<typeof adapterEnvSchema>;

export function parseAdapterEnv(env: Record<string, string | undefined>): AdapterEnv {
  const parsed = adapterEnvSchema.safeParse(env);
  if (!parsed.success) {
    // Paths and messages only: an env value can be a secret.
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid adapter environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  return parsed.data;
}

const MISSING: Record<Exclude<Runtime, 'memory'>, string[]> = {
  local: [
    'S3, SQS, DynamoDB and OpenSearch need the AWS SDK, so build this set with createLocalStackAdapters from @spur/adapters-aws',
  ],
  aws: [
    'the AWS adapters need the AWS SDK, so build this set with createAwsAdapters from @spur/adapters-aws',
  ],
};

export interface CreateAdaptersOptions {
  logger?: Logger;
  /**
   * `memory` only: receives the changes of the set's own tracking store, called without awaiting
   * (section 4 local topology). It is called only for writes made after the set is returned;
   * building the set makes no tracking change, so it may close over an indexer built from the
   * set's `search` and `clock` afterwards. `local` and `aws` throw whether or not it is set.
   */
  onTrackingChange?: (records: TrackingChangeRecord[]) => void;
  /**
   * The set's `Clock` (REQ-CON-006), which every adapter that reads the time uses. Default the
   * system clock. Only in-process callers (tests, the holdout runner) set it; no environment
   * variable does (CR-037 decision point 2).
   */
  clock?: Clock;
}

/**
 * Builds the adapter set for `runtime` (REQ-ARC-002). `memory` is complete; its `scripts` port is
 * the QuickJS sandbox (WP-202). `local` always throws and points to `createLocalStackAdapters` in
 * `@spur/adapters-aws` (WP-313): its adapters need the AWS SDK, which this package may not import.
 * `aws` throws likewise and points to `createAwsAdapters` (WP-604b).
 */
export function createAdapters(
  runtime: Runtime,
  env: Record<string, string | undefined>,
  options: CreateAdaptersOptions = {},
): LocalAdapterSet {
  const parsedRuntime = z.enum(['aws', 'local', 'memory']).safeParse(runtime);
  if (!parsedRuntime.success) {
    throw new SpurError('CONFIG_INVALID', 'SPUR_RUNTIME must be aws, local or memory', {
      details: { runtime },
    });
  }
  const config = parseAdapterEnv(env);
  const logger = options.logger ?? silentLogger;
  const clock = options.clock ?? new SystemClock();
  const queue = new MemoryJobQueue({
    clock,
    logger,
    visibilityTimeoutSeconds: config.SPUR_QUEUE_VISIBILITY_SECONDS,
    pollIntervalMs: config.SPUR_QUEUE_POLL_MS,
  });
  if (parsedRuntime.data !== 'memory') {
    const missing = MISSING[parsedRuntime.data];
    throw new SpurError(
      'CONFIG_INVALID',
      `SPUR_RUNTIME=${parsedRuntime.data} is missing adapters: ${missing.join(', ')}`,
      { details: { runtime: parsedRuntime.data, missing } },
    );
  }
  return {
    blobs: new MemoryBlobStore({ clock, presignBaseUrl: config.SPUR_PRESIGN_BASE_URL }),
    queue,
    consumer: queue,
    tracking: createMemoryTrackingStore({
      clock,
      ...(options.onTrackingChange === undefined ? {} : { onChange: options.onTrackingChange }),
    }),
    configSnapshots: new MemoryConfigSnapshots(),
    search: new MemorySearchIndex(),
    schedules: new MemoryScheduleStore(),
    secrets: new MemorySecretStore({ logger }),
    clock,
    mailer: new MemoryMailer(),
    tokens: new StaticTokenVerifier(config.SPUR_STATIC_TOKENS),
    scripts: createQuickJsRuntime(),
  };
}
