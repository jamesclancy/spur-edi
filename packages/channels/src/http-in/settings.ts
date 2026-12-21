import { z } from 'zod';
import type { SecretField } from '../types.ts';

export const HTTP_IN_TYPE = 'http-in';

/** Default body cap: the 50 MB file size cap of section 4 (NFR-06). */
export const DEFAULT_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** Media type without parameters, as in `text/csv` or `application/edifact`. */
const mediaTypeSchema = z
  .string()
  .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/, 'Expected a media type like text/csv')
  .transform((s) => s.toLowerCase());

/**
 * `http-in` settings (REQ-CH-008, REQ-SEC-006). `auth` picks the caller check; `mtls` adds a
 * client certificate requirement whose verified identity the edge passes in (WP-603 terminates
 * TLS). An empty or absent `allowedContentTypes` accepts any content type.
 */
export const httpInSettingsSchema = z.strictObject({
  auth: z.enum(['apiKey', 'hmac']),
  mtls: z
    .strictObject({
      /** Verified client identities (for example certificate subjects) the edge may pass in. */
      allowedIdentities: z.array(z.string().min(1).max(1024)).min(1).max(100),
    })
    .optional(),
  allowedContentTypes: z.array(mediaTypeSchema).max(50).optional(),
  maxBodyBytes: z
    .number()
    .int()
    .positive()
    .max(DEFAULT_MAX_BODY_BYTES)
    .default(DEFAULT_MAX_BODY_BYTES),
});
export type HttpInSettings = z.infer<typeof httpInSettingsSchema>;

/** Secret fields: the one matching `auth` must be set (REQ-CH-004). */
export const httpInSecretFields: readonly SecretField[] = [
  { name: 'apiKey', required: false, description: 'API key callers send (auth: apiKey)' },
  { name: 'hmacKey', required: false, description: 'HMAC-SHA256 signing key (auth: hmac)' },
];
