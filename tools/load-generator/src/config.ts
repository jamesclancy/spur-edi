import { z } from 'zod';

const port = z.coerce.number().int().min(1).max(65_535);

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
