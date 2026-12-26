// Entry point of the `job-ingest` Lambda (WP-602c, Q-691): S3 `Object Created` events for the
// inbox and Transfer Family AS2 events, delivered asynchronously by EventBridge. A failed receive
// rejects, so Lambda retries it and then sends it to the on-failure queue.
import { SpurError } from '@spur/domain';
import { container } from './container.ts';

if (!('receiveEvent' in container)) {
  throw new SpurError('CONFIG_INVALID', 'The job-ingest function needs SPUR_RUNTIME=aws', {
    details: { variable: 'SPUR_RUNTIME' },
  });
}

export const handler = container.receiveEvent;
