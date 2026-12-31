// The Zod to JSON Schema conversion behind the console's generated forms and the guide's generated
// reference (REQ-WEB-009, WP-903). The channel registry it reads lives in `./registry`, so code
// that only needs the conversion does not load the channel adapters.

export type { JsonSchema } from '@spur/ui';
export * from './form-schemas.ts';
