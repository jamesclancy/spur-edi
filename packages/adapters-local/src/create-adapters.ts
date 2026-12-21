import { SpurError } from '@spur/domain';
import type { AdapterSet, Runtime } from '@spur/ports';
import { z } from 'zod';
import { FolderBlobStore } from './blob-folder.ts';
import { MemoryBlobStore } from './blob-memory.ts';
import { SystemClock } from './clock.ts';
import { MemoryConfigSnapshots } from './config-memory.ts';
import { type Logger, silentLogger } from './logger.ts';
import { MemoryMailer } from './mail-memory.ts';
import { MemoryJobQueue } from './queue-memory.ts';
import { MemoryScheduleStore } from './schedule.ts';
import { MemorySearchIndex } from './search-memory.ts';
import { EnvFileSecretStore, MemorySecretStore } from './secrets.ts';
import { StaticTokenVerifier, staticTokensSchema } from './token-static.ts';
import { createMemoryTrackingStore } from './tracking-memory.ts';

/** Ports that later work packages add adapters for. */
export type DeferredPort = 'scripts';

/** Every port this package covers (REQ-ARC-002). */
export type LocalAdapterSet = Omit<AdapterSet, DeferredPort>;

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
    'TrackingStore on DynamoDB Local (adapters-aws, wiring with WP-313)',
    'SearchIndex for the OpenSearch container (OpenSearchIndex in adapters-aws, not wired here)',
    'ScriptRuntime (WP-202)',
    'BlobStore and JobQueue for the local S3 and SQS containers (WP-313)',
  ],
  aws: ['every AWS adapter (WP-604)'],
};

/**
 * Builds the adapter set for `runtime` (REQ-ARC-002). `memory` is complete for the ports this
 * package covers. `local` and `aws` throw SpurError naming each missing adapter until the work
 * packages that add them land.
 */
export function createAdapters(
  runtime: Runtime,
  env: Record<string, string | undefined>,
  options: { logger?: Logger } = {},
): LocalAdapterSet {
  const parsedRuntime = z.enum(['aws', 'local', 'memory']).safeParse(runtime);
  if (!parsedRuntime.success) {
    throw new SpurError('CONFIG_INVALID', 'SPUR_RUNTIME must be aws, local or memory', {
      details: { runtime },
    });
  }
  const config = parseAdapterEnv(env);
  const logger = options.logger ?? silentLogger;
  const clock = new SystemClock();
  const queue = new MemoryJobQueue({
    clock,
    logger,
    visibilityTimeoutSeconds: config.SPUR_QUEUE_VISIBILITY_SECONDS,
    pollIntervalMs: config.SPUR_QUEUE_POLL_MS,
  });
  if (parsedRuntime.data !== 'memory') {
    if (parsedRuntime.data === 'local') {
      // Built to prove they work with this environment; the set is incomplete without the rest.
      new FolderBlobStore({ root: config.SPUR_BLOB_DIR, clock });
      new EnvFileSecretStore({ path: config.SPUR_SECRETS_FILE, logger });
    }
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
    tracking: createMemoryTrackingStore({ clock }),
    configSnapshots: new MemoryConfigSnapshots(),
    search: new MemorySearchIndex(),
    schedules: new MemoryScheduleStore(),
    secrets: new MemorySecretStore({ logger }),
    clock,
    mailer: new MemoryMailer(),
    tokens: new StaticTokenVerifier(config.SPUR_STATIC_TOKENS),
  };
}
