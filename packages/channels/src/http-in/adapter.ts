import { SpurError } from '@spur/domain';
import type { InboundChannelAdapter } from '../types.ts';
import {
  HTTP_IN_TYPE,
  type HttpInSettings,
  httpInSecretFields,
  httpInSettingsSchema,
} from './settings.ts';

/**
 * `http-in` registry entry (REQ-CH-008). It is a push channel, so it has no poll; requests
 * arrive through `createHttpInHandler`. The connection test checks that the secret for the
 * configured auth kind is set, since there is no remote to reach.
 */
export const httpInAdapter: InboundChannelAdapter<HttpInSettings> = {
  type: HTTP_IN_TYPE,
  settings: httpInSettingsSchema,
  secretFields: httpInSecretFields,
  async test(s, secrets) {
    const field = s.auth === 'apiKey' ? 'apiKey' : 'hmacKey';
    if (secrets[field] === undefined) {
      throw new SpurError('CHANNEL_AUTH', 'The channel secret for its auth kind is not set', {
        details: { field },
      });
    }
    return { ok: true, latencyMs: null, errorCode: null, message: null };
  },
};
