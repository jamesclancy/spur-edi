import { defineHook } from '@spur/mapping-sdk';

// AC3: an arrow function with an expression body returns an invalid name.
export default defineHook({
  kind: 'outboundFilename',
  filename: (file) => `${file.messageType}/${file.artifactId}`,
});
