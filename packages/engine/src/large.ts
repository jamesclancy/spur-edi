import type { Stage } from '@spur/domain';
import type { Artifact, QueueName } from '@spur/ports';
import { DEFAULT_MAX_FILE_BYTES, type FileLimits } from './receive/limits.ts';
import type { EngineDeps, StageDefinition } from './types.ts';

// The large-file path (CR-044): a file above the Lambda cap, and up to the large-file cap, has its
// process job and its deliver job run from the `large` queue, by a Fargate task (WP-709b) or the
// local worker. Chunk jobs never go there: each chunk is small enough for Lambda (REQ-ENG-008).

/** Both caps of a worker; without a large-file cap the path is off (equal caps). */
export function fileLimitsOf({
  maxFileBytes = DEFAULT_MAX_FILE_BYTES,
  largeFileMaxBytes,
}: Pick<EngineDeps, 'maxFileBytes' | 'largeFileMaxBytes'>): FileLimits {
  return { maxFileBytes, largeFileMaxBytes: Math.max(largeFileMaxBytes ?? 0, maxFileBytes) };
}

/** Whether the worker has a large-file path at all. */
export const hasLargePath = (limits: FileLimits): boolean =>
  limits.largeFileMaxBytes > limits.maxFileBytes;

/** The stage of each queue whose job runs on `large` for a file above the Lambda cap. */
const LARGE_STAGES: ReadonlyMap<QueueName, Stage> = new Map<QueueName, Stage>([
  ['process', 'received'],
  ['deliver', 'enveloped'],
]);

/** The definitions the `large` handler serves: the same stages, on the `large` queue. */
export function largeDefinitions(definitions: readonly StageDefinition[]): StageDefinition[] {
  return definitions
    .filter((d) => LARGE_STAGES.get(d.queue) === d.stage)
    .map((d) => ({ ...d, queue: 'large' }));
}

/** Whether a job of this queue and stage may belong on `large`. A chunk job never does. */
export const mayBeLarge = (queue: QueueName, stage: Stage, chunked: boolean): boolean =>
  !chunked && LARGE_STAGES.get(queue) === stage;

/**
 * Whether a file waiting for its job is above the Lambda cap, by the size its blob reference
 * records: every outbound file has one, and a received file above the cap gets one at receive.
 * Waiting is `queued`, or `processing` with a lease that ended: a sweep that sent the job and died
 * before moving the item back, or a job SQS delivered twice (#346 review). A live lease is left to
 * the job that holds it.
 */
export function isAboveLambdaCap(
  artifact: Artifact | null,
  limits: FileLimits,
  now: Date,
): boolean {
  if (artifact === null) return false;
  const { status, leaseUntil, blob } = artifact;
  const waiting =
    status === 'queued' ||
    (status === 'processing' && leaseUntil !== undefined && leaseUntil < now.toISOString());
  return waiting && blob?.length !== undefined && blob.length > limits.maxFileBytes;
}
