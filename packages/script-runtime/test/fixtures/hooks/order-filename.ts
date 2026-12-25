import { defineHook } from '@spur/mapping-sdk';

// AC1: an outbound filename hook naming the file after its control reference.
export default defineHook({
  kind: 'outboundFilename',
  filename(file) {
    return `ORD_${file.controlRef}.edi`;
  },
});
