import { z } from 'zod';
import { commonInboundShape } from '../common-settings.ts';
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
 * TLS). An empty or absent `allowedContentTypes` accepts any content type. The two duplicate
 * settings are the common inbound fields themselves (REQ-CH-003, Q-269 point 4); the polling
 * fields are left out, because nothing polls an `http-in` channel.
 */
export const httpInSettingsSchema = z.strictObject({
  auth: z
    .enum(['apiKey', 'hmac'])
    .describe(
      'How a caller proves who it is: apiKey sends the API key secret; hmac signs the body with HMAC-SHA256 using the HMAC key secret.',
    ),
  mtls: z
    .strictObject({
      /** Verified client identities (for example certificate subjects) the edge may pass in. */
      allowedIdentities: z
        .array(z.string().min(1).max(1024))
        .min(1)
        .max(100)
        .describe(
          'Verified client certificate identities, for example certificate subjects, that may call; 1 to 100.',
        ),
    })
    .optional()
    .describe(
      'Also require a client certificate, checked at the custom domain. Unset means no client certificate is asked for.',
    ),
  allowedContentTypes: z
    .array(mediaTypeSchema)
    .max(50)
    .optional()
    .describe(
      'Media types a caller may send, such as text/csv, without parameters; up to 50. Empty or unset accepts any.',
    ),
  maxBodyBytes: z
    .number()
    .int()
    .positive()
    .max(DEFAULT_MAX_BODY_BYTES)
    .default(DEFAULT_MAX_BODY_BYTES)
    .describe('Largest request body accepted, in bytes. Default and maximum 52428800 (50 MB).'),
  duplicatePolicy: commonInboundShape.duplicatePolicy,
  duplicateWindowDays: commonInboundShape.duplicateWindowDays,
});
export type HttpInSettings = z.infer<typeof httpInSettingsSchema>;

/** Secret fields: the one matching `auth` must be set (REQ-CH-004). */
export const httpInSecretFields: readonly SecretField[] = [
  { name: 'apiKey', required: false, description: 'API key callers send (auth: apiKey)' },
  { name: 'hmacKey', required: false, description: 'HMAC-SHA256 signing key (auth: hmac)' },
];
