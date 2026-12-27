import { QUEUE_NAMES } from '@spur/adapters-aws';
import { STAGES } from '@spur/domain';
import { z } from 'zod';

/** The plan of one chaos worker process, as JSON. Read by `worker-child.ts` only. */
export const CHAOS_CHILD_VARIABLE = 'SPUR_CHAOS_CHILD';

/** Where a worker process stops for the test to kill it (AC2). */
export const killPointSchema = z.discriminatedUnion('at', [
  /** Receive (section 8 stage 1): the inbound object's put, before or after it is written. */
  z.object({ at: z.literal('store'), when: z.enum(['before', 'after']) }),
  /** A job at this stage has just taken its lease. */
  z.object({ at: z.literal('lease'), stage: z.enum(STAGES) }),
  /** Jobs have just been sent to this queue; the sender's flip has not happened (Q-257). */
  z.object({ at: z.literal('send'), queue: z.enum(QUEUE_NAMES as [string, ...string[]]) }),
  /** A job at this stage has done its work and is about to flip its artifact. */
  z.object({ at: z.literal('complete'), stage: z.enum(STAGES) }),
  /**
   * The receive has committed (inbound object stored, file recorded as seen, process job sent)
   * and the source file is about to be deleted: the post-action, before it removes anything.
   */
  z.object({ at: z.literal('source'), when: z.literal('delete') }),
]);
export type KillPoint = z.infer<typeof killPointSchema>;

export const childPlanSchema = z.object({
  env: z.record(z.string(), z.string()),
  /** The inbound folder, watched or polled. */
  inbound: z.string(),
  /** JSON lines: write units, roots, clock moves, source removals. */
  reportFile: z.string(),
  clockOffsetMs: z.number().int().nonnegative(),
  duplicate: z.boolean().default(false),
  /** Stop at the `nth` time (from 1) this process reaches `point`. */
  kill: z.object({ point: killPointSchema, nth: z.number().int().min(1) }).optional(),
});
export type ChildPlan = z.input<typeof childPlanSchema>;
