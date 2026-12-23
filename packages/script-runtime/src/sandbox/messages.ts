import { MAX_READ_FIELD, MAX_READ_PATH, MAX_TRACKED_READS } from '@spur/mapping-sdk/runtime';
import { z } from 'zod';
import {
  BRIDGE_FUNCTIONS,
  MAX_BRIDGE_ARGS,
  START_MAPPING,
  type WorkerMessage,
} from './protocol.ts';

// REQ-CON-003: the worker runs tenant scripts, so its messages are external input to the host.
// Every message is parsed here before the host acts on it; anything else is a protocol violation
// that ends the run with INTERNAL and replaces the worker. The worker never sends a script value
// this schema refuses (worker.ts, toWire and MAX_BRIDGE_ARGS), so only a faulty worker gets here.

const thrown = z.strictObject({
  name: z.string().optional(),
  message: z.string().optional(),
  stack: z.string().optional(),
  code: z.string().optional(),
});

const report = z.strictObject({
  setupThrown: thrown.optional(),
  thrown: thrown.optional(),
  json: z.string().optional(),
  stackBreach: z.literal(true).optional(),
  hostStackOverflow: z.literal(true).optional(),
  memoryCapped: z.literal(true).optional(),
  instanceFault: z.literal(true).optional(),
});

const wireValue = z.union([
  z.string(),
  z.number(),
  z.boolean(),
  z.null(),
  z.undefined(),
  z.strictObject({ rejected: z.literal(true) }),
]);

const runId = z.number().int().positive();

const workerMessage = z.discriminatedUnion('type', [
  z.strictObject({ type: z.literal('ready') }),
  z.strictObject({
    type: z.literal('call'),
    id: runId,
    fn: z.enum([...BRIDGE_FUNCTIONS, START_MAPPING]),
    args: z.array(wireValue).max(MAX_BRIDGE_ARGS),
  }),
  z.strictObject({ type: z.literal('done'), id: runId, report }),
]);

/** The message, or undefined when it is not one the protocol allows. */
export function parseWorkerMessage(value: unknown): WorkerMessage | undefined {
  const parsed = workerMessage.safeParse(value);
  return parsed.success ? (parsed.data as WorkerMessage) : undefined;
}

// WP-205 part 2: the reads a run records when the test bench asks for them ride in the prelude's
// JSON result. Their bounds are the SDK runtime's own; a list past them is dropped, never an
// error, so read tracking cannot change a run's outcome.
const trackedReads = z.strictObject({
  reads: z
    .array(z.tuple([z.string().max(MAX_READ_PATH), z.string().min(1).max(MAX_READ_FIELD)]))
    .max(MAX_TRACKED_READS),
  incomplete: z.literal(true).optional(),
});

/** Tracked reads as the bench receives them; `complete` is false when any read was dropped. */
export interface ReadReport {
  reads: Array<[path: string, field: string]>;
  complete: boolean;
}

/** The run's tracked reads, or an empty incomplete report when they are missing or invalid. */
export function parseTrackedReads(value: unknown): ReadReport {
  const parsed = trackedReads.safeParse(value);
  if (!parsed.success) return { reads: [], complete: false };
  return { reads: parsed.data.reads, complete: parsed.data.incomplete === undefined };
}
