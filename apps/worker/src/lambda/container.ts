import { createChannelRegistry } from '@spur/channels';
import { createChannelSettingsRegistry } from '@spur/domain';
import { buildWorker } from '../worker.ts';

/**
 * No channel type is registered: only the `memory` runtime builds here so far, and its set holds no
 * files to deliver. The change that adds the `aws` runtime (WP-604) must register the types too, or
 * each file to deliver ends in `error` with `NOT_FOUND`.
 */
const channels = createChannelRegistry(createChannelSettingsRegistry());

/** Built when the module loads: once per Lambda container, reused by every invocation. */
export const worker = buildWorker(process.env, { channels });
