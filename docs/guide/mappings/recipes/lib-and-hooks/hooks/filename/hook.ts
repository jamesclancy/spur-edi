import { fileSafe } from '@lib/text';
import { defineHook } from '@spur/mapping-sdk';

// Outbound file name: ORDER_<partner>_<business reference>.json, or the artifact id without one.
export default defineHook({
  kind: 'outboundFilename',
  filename(file, ctx) {
    const ref = file.businessRef ?? file.artifactId.slice(0, 8);
    return `ORDER_${ctx.partners.to.code}_${fileSafe(ref)}.json`;
  },
});
