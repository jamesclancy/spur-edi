import { defineHook } from '@spur/mapping-sdk';

// AC2: an envelope override that sets the X12 interchange sender id.
export default defineHook({
  kind: 'envelopeOverride',
  fields(_doc, ctx) {
    ctx.log.info('override for route', { route: ctx.route.code });
    return { ISA06: 'ACME' };
  },
});
