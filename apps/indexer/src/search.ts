import { OpenSearchIndex, openSearchTransport, type SigV4Credentials } from '@spur/adapters-aws';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

const envSchema = z
  .object({
    SPUR_RUNTIME: z.enum(['aws', 'local', 'memory']).optional(),
    SPUR_OPENSEARCH_URL: z.url(),
    SPUR_AWS_REGION: z.string().min(1).optional(),
  })
  .superRefine((env, ctx) => {
    if (env.SPUR_RUNTIME !== 'aws') return;
    // REQ-SEC-004, ADR-005: the managed domain over TLS, signed for its region.
    if (new URL(env.SPUR_OPENSEARCH_URL).protocol !== 'https:') {
      ctx.addIssue({ code: 'custom', path: ['SPUR_OPENSEARCH_URL'], message: 'Must be https' });
    }
    if (env.SPUR_AWS_REGION === undefined) {
      ctx.addIssue({ code: 'custom', path: ['SPUR_AWS_REGION'], message: 'Required under aws' });
    }
  });

export interface IndexerSearchOptions {
  /** Credentials for the signer; default the provider chain (the function's role). Tests only. */
  getCredentials?: () => Promise<SigV4Credentials>;
}

/**
 * The indexer's search index (WP-604b deliverable 6): under `SPUR_RUNTIME=aws` every request is
 * SigV4-signed for the domain's region (ADR-005); otherwise unsigned, as the local container
 * expects. Problems name the variable, never its value.
 */
export function indexerSearch(
  source: Record<string, string | undefined>,
  options: IndexerSearchOptions = {},
): OpenSearchIndex {
  const parsed = envSchema.safeParse(source);
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`);
    throw new SpurError('CONFIG_INVALID', `Invalid indexer environment: ${problems.join('; ')}`, {
      details: { problems },
    });
  }
  const env = parsed.data;
  const signed =
    env.SPUR_RUNTIME === 'aws' && env.SPUR_AWS_REGION !== undefined
      ? {
          sigv4: {
            region: env.SPUR_AWS_REGION,
            ...(options.getCredentials === undefined
              ? {}
              : { getCredentials: options.getCredentials }),
          },
        }
      : {};
  return new OpenSearchIndex({ transport: openSearchTransport(env.SPUR_OPENSEARCH_URL, signed) });
}
