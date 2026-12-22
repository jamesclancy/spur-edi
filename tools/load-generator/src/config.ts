import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);

/**
 * The fingerprints (base64 SHA-256, no padding) of the SFTP twin's dev-only host keys in
 * docker/sftp/dev-only-host-keys: the same pins compose gives the partner simulator.
 */
export const DEV_ONLY_SFTP_HOST_KEYS = [
  '9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM',
  '8+7qk74VP1xHloyv4L2VCT/01PQarlqr8Ye0PKAl3Hw',
] as const;

/** A comma-separated fingerprint list with at least one entry; SFTP never runs unpinned. */
const hostKeys = z
  .string()
  .transform((v) =>
    v
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean),
  )
  .pipe(z.array(z.string()).min(1));

/** Load run options, validated at the boundary (CLI flags and environment). */
export const loadOptionsSchema = z
  .strictObject({
    channel: z.enum(['folder', 'sftp', 'http', 's3']),
    partners: z.coerce.number().int().min(1).max(100_000).default(10),
    /** Target files per second. */
    rate: z.coerce.number().positive().max(100_000).default(50),
    duration: z.coerce.number().positive().max(86_400).default(60),
    mode: z.enum(['steady', 'burst']).default('steady'),
    /** Files per burst in burst mode; default one second's worth. */
    burstSize: z.coerce.number().int().min(1).max(1_000_000).optional(),
    seed: z
      .string()
      .regex(/^[A-Za-z0-9._-]{1,64}$/)
      .default('1'),
    /** Line items per file: the file size knob. */
    lines: z.coerce.number().int().min(1).max(10_000).default(3),
    maxInFlight: z.coerce.number().int().min(1).max(10_000).default(256),
    folder: z.string().min(1).optional(),
    sftpHost: z.string().min(1).default('127.0.0.1'),
    sftpPort: port.default(2222),
    sftpUser: z.string().min(1).default('spur'),
    sftpPassword: z.string().min(1).default('dev-only-sftp'),
    sftpDir: z.string().min(1).default('upload/load'),
    sftpSessions: z.coerce.number().int().min(1).max(64).default(4),
    /** Pinned SFTP host key fingerprints; unset means the twin's dev-only keys. */
    sftpHostKeys: hostKeys.default([...DEV_ONLY_SFTP_HOST_KEYS]),
    url: z.url().optional(),
    apiKey: z.string().min(1).optional(),
    s3Endpoint: z.url().default('http://127.0.0.1:7070'),
    s3Bucket: z.string().min(3).default('spur-local-payloads'),
    s3Prefix: z.string().default('load/'),
    s3Region: z.string().min(1).default('us-east-1'),
    s3AccessKeyId: z.string().min(1).default('devonlyaccesskey'),
    s3SecretAccessKey: z.string().min(1).default('dev-only-secret-key'),
  })
  .superRefine((o, ctx) => {
    if (o.channel === 'folder' && o.folder === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['folder'],
        message: 'required for the folder channel',
      });
    }
    if (o.channel === 'http' && o.url === undefined) {
      ctx.addIssue({ code: 'custom', path: ['url'], message: 'required for the http channel' });
    }
  });
export type LoadOptions = z.infer<typeof loadOptionsSchema>;

/** Parses options; the error names options only, never their values. */
export function parseLoadOptions(input: Record<string, unknown>): LoadOptions {
  const parsed = loadOptionsSchema.safeParse(input);
  if (!parsed.success) {
    const paths = parsed.error.issues.map((i) => i.path.join('.') || '(options)');
    throw new Error(`Invalid load options: ${[...new Set(paths)].join(', ')}`);
  }
  return parsed.data;
}
