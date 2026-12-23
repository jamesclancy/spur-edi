import { SpurError } from '@spur/domain';
import { cancellationReasons, isWriteConflict } from './item-table.ts';

/** Attempts of one write that keeps meeting other transactions (CR-031 "Contention"). */
export const CONFLICT_ATTEMPTS = 8;
const BASE_DELAY_MS = 20;

/** Reasons that say nothing about the data: the same transaction can succeed a moment later. */
const TRANSIENT = new Set([
  'TransactionConflict',
  'ThrottlingError',
  'ProvisionedThroughputExceeded',
]);

/**
 * Runs `attempt(n)` until it does not meet a transaction conflict or throttling, with jittered
 * back-off. The AWS SDK does not retry a canceled transaction itself. A failed condition is
 * rethrown for the caller to read. Everything else ends as INTERNAL, never CONFLICT: the engine
 * reads CONFLICT on a flip as a lost lease and acknowledges the message.
 */
export async function retryConflicts<T>(attempt: (n: number) => Promise<T>): Promise<T> {
  for (let n = 0; ; n++) {
    try {
      return await attempt(n);
    } catch (error) {
      const reasons = cancellationReasons(error);
      if (reasons === undefined && !isWriteConflict(error)) throw error;
      if (reasons?.includes('ConditionalCheckFailed')) throw error;
      if (reasons !== undefined && !reasons.some((r) => TRANSIENT.has(r))) {
        throw new SpurError('INTERNAL', 'Tracking transaction failed', {
          details: { cancellationReasons: [...new Set(reasons)] },
          cause: error,
        });
      }
      if (n + 1 >= CONFLICT_ATTEMPTS) {
        throw new SpurError('INTERNAL', 'Tracking write kept conflicting with other writes', {
          details: { attempts: CONFLICT_ATTEMPTS },
          cause: error,
        });
      }
      const delay = Math.random() * BASE_DELAY_MS * 2 ** n;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}
