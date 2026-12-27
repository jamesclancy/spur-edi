import { createHash } from 'node:crypto';
import { SPUR_ID_NAMESPACE, SpurError } from '@spur/domain';
import type { BaseLogger } from '@spur/graphql';
import type { Clock, TrackingStore } from '@spur/ports';
import { z } from 'zod';

// WP-720 (Q-750): `applyConfigImport` answers with the import run once the diff hash checks out;
// the recompile and the import transaction run afterwards, through this seam. Under `local` and
// `memory` they run in the API process after the response (`inline-after-response`); under `aws`
// in the `import` function, invoked asynchronously (`lambda-event`).

/** What the asynchronous import needs; the payload of the `import` function's event. */
export interface ImportJob {
  tenantId: string;
  runId: string;
  /** The staged bundle, already checked against the tenant and purpose (`resolveUploadKey`). */
  uploadKey: string;
  expectedDiffHash: string;
  /** The admin who applied the import; its audit entries name them. */
  actorId: string;
}

/** Runs one import job to its end, completing its run; never throws for a bundle fault. */
export type ImportExecutor = (job: ImportJob) => Promise<void>;

/** Starts an import job. `done` when the job has already run to its end. */
export interface ImportRunner {
  start(job: ImportJob): Promise<'started' | 'done'>;
}

const importJobSchema = z
  .strictObject({
    tenantId: z.uuid(),
    runId: z.uuid(),
    uploadKey: z.string().min(1).max(1024),
    expectedDiffHash: z.string().regex(/^[0-9a-f]{64}$/, 'Not a diff hash'),
    actorId: z.uuid(),
  })
  .refine((job) => job.uploadKey.startsWith(`t/${job.tenantId}/uploads/`), {
    path: ['uploadKey'],
    message: "Not an upload key of the job's tenant",
  });

/** The job of an `import` event, validated at the boundary (REQ-CON-003); paths only. */
export function parseImportJob(input: unknown): ImportJob {
  const parsed = importJobSchema.safeParse(input);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.') || '(job)'}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Not an import job: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  return parsed.data;
}

/**
 * The run id of an import (WP-720 AC3): UUIDv5 of tenant, upload key and diff hash in the Spur
 * namespace (REQ-CON-007), so applying the same upload twice with the same hash names one run,
 * and the second call answers that run instead of importing again.
 */
export function importRunId(tenantId: string, uploadKey: string, diffHash: string): string {
  const namespace = Buffer.from(SPUR_ID_NAMESPACE.replaceAll('-', ''), 'hex');
  const name = Buffer.from(`${tenantId.toLowerCase()}|import|${uploadKey}|${diffHash}`, 'utf8');
  const hash = createHash('sha1').update(namespace).update(name).digest();
  // RFC 9562 section 5.5: version 5, variant 10.
  hash[6] = ((hash[6] ?? 0) & 0x0f) | 0x50;
  hash[8] = ((hash[8] ?? 0) & 0x3f) | 0x80;
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** A failure's code or name for a log line; never its message, which could quote a value. */
export const errorCodeOf = (error: unknown): string => {
  const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
  return typeof code === 'string' ? code : typeof name === 'string' ? name : 'unknown';
};

/**
 * Local runner (`local`, `memory`): the job runs in this process once the current request has
 * answered, so `applyConfigImport` returns the run first. With `wait` the job runs before the
 * answer instead: the `aws` API without an `import` function, and tests that read the result at
 * once. A job that throws is logged by code; its run is left to the executor.
 */
export function inlineImportRunner(
  execute: ImportExecutor,
  options: { wait?: boolean; logger?: BaseLogger } = {},
): ImportRunner {
  const crashed = (job: ImportJob) => (error: unknown) => {
    options.logger?.error('bundle_import.crashed', {
      runId: job.runId,
      code: errorCodeOf(error),
    });
  };
  return {
    async start(job) {
      if (options.wait === true) {
        await execute(job).catch(crashed(job));
        return 'done';
      }
      setImmediate(() => {
        execute(job).catch(crashed(job));
      });
      return 'started';
    },
  };
}

/** `aws` runner: one asynchronous invoke of the `import` function per job (Q-750, Q-726). */
export function lambdaImportRunner(options: {
  functionName: string;
  invoke: (input: { functionName: string; payload: string }) => Promise<void>;
}): ImportRunner {
  return {
    async start(job) {
      await options.invoke({ functionName: options.functionName, payload: JSON.stringify(job) });
      return 'started';
    },
  };
}

/**
 * Ends a run that is still running as `error`, as when the import could not start or crashed.
 * A run that has ended, or is unknown, is left as it is.
 */
export async function failImportRun(
  tracking: Pick<TrackingStore, 'getRun' | 'completeRun'>,
  clock: Clock,
  tenantId: string,
  runId: string,
): Promise<void> {
  const run = await tracking.getRun(tenantId, runId);
  if (run === null || run.status !== 'running') return;
  await tracking.completeRun(tenantId, runId, {
    status: 'error',
    endedAt: clock.now().toISOString(),
  });
}
