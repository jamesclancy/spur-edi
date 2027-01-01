import { SpurError } from '@spur/domain';
import type { InboundChannelAdapter, OutboundChannelAdapter } from '../types.ts';
import {
  AS2_CHANNEL_TYPE,
  AS2_SECRET_FIELDS,
  type As2InboundSettings,
  type As2OutboundSettings,
  as2InboundSettingsSchema,
  as2OutboundSettingsSchema,
} from './settings.ts';

// WP-844: a deployment without a Transfer Family server (the `test` environment, to save its
// hourly cost) cannot receive or send AS2. The type stays registered with its settings schemas,
// so stored channels still load and list, but every test and send is refused with CONFIG_INVALID
// and the reason, and nothing calls Transfer Family.

/** The reason saving, testing or sending on an `as2` channel is refused without Transfer Family. */
export const AS2_WITHOUT_TRANSFER_MESSAGE =
  'AS2 is not available in this deployment: it has no AWS Transfer Family server';

/** `registerAs2Channel` options of a deployment that cannot run `as2`. */
export interface As2Unavailable {
  /** The reason shown when a channel is saved, tested or used. */
  unavailable: string;
}

/** Both `as2` adapters, refusing every test and send with `reason`. */
export function unavailableAs2Adapters(reason: string): {
  inbound: InboundChannelAdapter<As2InboundSettings>;
  outbound: OutboundChannelAdapter<As2OutboundSettings>;
} {
  const refuse = async (): Promise<never> => {
    throw new SpurError('CONFIG_INVALID', reason);
  };
  const common = {
    type: AS2_CHANNEL_TYPE,
    secretFields: AS2_SECRET_FIELDS,
    unavailable: reason,
    test: refuse,
  };
  return {
    inbound: { ...common, settings: as2InboundSettingsSchema },
    outbound: {
      ...common,
      settings: as2OutboundSettingsSchema,
      supportsRename: false,
      send: refuse,
    },
  };
}
