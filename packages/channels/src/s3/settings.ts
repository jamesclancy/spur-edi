import { z } from 'zod';
import { commonOutboundShape, inboundSettingsSchema } from '../common-settings.ts';
import type { SecretField } from '../types.ts';

// Section 11 row `s3`: a bucket prefix, read by S3 event or by polling, written by put.

/** S3 bucket names (the general purpose bucket rules, without the deprecated forms). */
const bucketSchema = z
  .string()
  .min(3)
  .max(63)
  .regex(/^[a-z0-9][a-z0-9.-]*[a-z0-9]$/, 'Not a valid bucket name');

/** A key prefix: no leading `/`, normalised to end in `/` unless empty. */
const prefixSchema = z
  .string()
  .max(1024)
  .refine((p) => !p.startsWith('/'), 'A key prefix does not start with /')
  .refine((p) => !p.split('/').includes('..'), 'A key prefix has no .. segment');

const connectionShape = {
  bucket: bucketSchema.describe(
    'Name of the S3 bucket: 3 to 63 lower-case letters, digits, dots or dashes.',
  ),
  region: z
    .string()
    .regex(/^[a-z]{2}(-[a-z]+)+-\d+$/, 'Not a valid region')
    .default('us-east-1')
    .describe('AWS region of the bucket, for example eu-west-1. Default us-east-1.'),
  /** Endpoint override for the local S3-compatible server (Q-012); refused unless allowed. */
  endpoint: z
    .url({ protocol: /^https?$/ })
    .optional()
    .describe(
      'http or https URL of an S3-compatible server in place of AWS, for local development. Refused unless the deployment allows it.',
    ),
  /** Path-style addressing; defaults to true when `endpoint` is set. */
  forcePathStyle: z
    .boolean()
    .optional()
    .describe(
      'Address the bucket in the URL path rather than the host name. Unset means on when an endpoint is set, off otherwise.',
    ),
};

export const s3InboundSettingsSchema = inboundSettingsSchema({
  ...connectionShape,
  /** Prefix the poll lists; only objects directly under it are picked up. */
  prefix: prefixSchema
    .default('')
    .describe(
      'Key prefix the poll lists, without a leading /. Only objects directly under it are picked up. Default empty, the whole bucket.',
    ),
  /** Prefix received objects are copied under for `postAction: move`; same rules as `prefix`. */
  moveTo: prefixSchema
    .min(1)
    .optional()
    .describe(
      'Key prefix a stored object is moved to with post-action move. Same rules as the prefix, and different from it.',
    ),
}).superRefine((value, ctx) => {
  // Moving onto the listed prefix would copy an object onto itself and then delete it.
  if (
    value.moveTo !== undefined &&
    normalizePrefix(value.moveTo) === normalizePrefix(value.prefix)
  ) {
    ctx.addIssue({
      code: 'custom',
      path: ['moveTo'],
      message: 'moveTo must differ from the inbound prefix',
    });
  }
});
export type S3InboundSettings = z.infer<typeof s3InboundSettingsSchema>;

export const s3OutboundSettingsSchema = z.strictObject({
  ...commonOutboundShape,
  ...connectionShape,
  /**
   * Prefix the final key is written under. Each send first reads the final key's metadata
   * (REQ-ENG-006), so the role needs `s3:GetObject` and `s3:ListBucket` on it: without
   * ListBucket, S3 answers a missing key with 403, and every send fails with CHANNEL_AUTH.
   */
  keyPrefix: prefixSchema
    .default('')
    .describe(
      'Key prefix outbound files are written under, without a leading /. The role needs s3:GetObject and s3:ListBucket on it. Default empty.',
    ),
  /** Put under a temporary key, then copy to the final key (REQ-CH-001). */
  rename: z
    .boolean()
    .default(true)
    .describe(
      'Write each file under a temporary key, then copy it to the final key, so a reader never sees a partial file. Default on.',
    ),
});
export type S3OutboundSettings = z.infer<typeof s3OutboundSettingsSchema>;

/**
 * Static credentials, optional: without them the runtime's own role is used under `local`. Under
 * `aws` they are required (Q-704, `S3AdapterOptions.requireCredentials`).
 */
export const S3_SECRET_FIELDS: readonly SecretField[] = [
  { name: 'accessKeyId', required: false, description: 'Access key id' },
  { name: 'secretAccessKey', required: false, description: 'Secret access key' },
];

/** `in/` for `in`, `in/` for `in/`, empty for empty. */
export function normalizePrefix(prefix: string): string {
  return prefix === '' || prefix.endsWith('/') ? prefix : `${prefix}/`;
}
