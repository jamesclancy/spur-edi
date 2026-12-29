import { z } from 'zod';
import { SpurError } from './errors.ts';
import { idSchema } from './ids.ts';
import { stageSchema } from './vocab.ts';
import { webhookJobSchema } from './webhook-event.ts';

const TRACEPARENT = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;

/**
 * W3C Trace Context `traceparent` header. Version `ff` is invalid; version `00`
 * has exactly four fields; trace id and parent id must not be all zeros.
 */
export function isValidTraceparent(value: string): boolean {
  const match = TRACEPARENT.exec(value);
  if (match === null) return false;
  const [, version, traceId, parentId, , rest] = match;
  if (version === 'ff') return false;
  if (version === '00' && rest !== undefined) return false;
  if (/^0+$/.test(traceId ?? '') || /^0+$/.test(parentId ?? '')) return false;
  return true;
}

export const traceparentSchema = z
  .string()
  .refine(isValidTraceparent, { message: 'Invalid W3C traceparent' });

export const jobChunkSchema = z.strictObject({
  index: z.int().nonnegative(),
  offset: z.int().nonnegative(),
  length: z.int().positive(),
});
export type JobChunk = z.infer<typeof jobChunkSchema>;

/** The job message of the document queues (REQ-ENG-002). Unknown keys are rejected. */
export const documentJobSchema = z.strictObject({
  tenantId: idSchema,
  artifactId: idSchema,
  stage: stageSchema,
  attempt: z.int().nonnegative(),
  runId: idSchema,
  traceparent: traceparentSchema,
  chunk: jobChunkSchema.optional(),
});
export type DocumentJob = z.infer<typeof documentJobSchema>;

/**
 * Every job message: a document job (REQ-ENG-002) or, on the `webhook` queue, a webhook job
 * (CR-092 section 2). A document job has no `type`, so the two never overlap.
 */
export const jobMessageSchema = z.union([documentJobSchema, webhookJobSchema]);
export type JobMessage = z.infer<typeof jobMessageSchema>;

/** True for the job message of the `webhook` queue. */
export function isWebhookJob(job: JobMessage): job is z.infer<typeof webhookJobSchema> {
  return 'type' in job && job.type === 'webhook';
}

/**
 * The job as a document job. Document queues never carry a webhook job, so one here is a bug:
 * throws `INTERNAL`.
 */
export function asDocumentJob(job: JobMessage): DocumentJob {
  if (isWebhookJob(job)) throw new SpurError('INTERNAL', 'A webhook job on a document queue');
  return job;
}
