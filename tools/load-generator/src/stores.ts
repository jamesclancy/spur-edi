import {
  bootstrapSearchIndex,
  createAwsAdapters,
  createLocalStackAdapters,
  OpenSearchIndex,
  openSearchTransport,
} from '@spur/adapters-aws';
import type { SearchIndex, TrackingStore } from '@spur/ports';
import { z } from 'zod';

/** Where a staging command reads or writes (Q-690): the local stack, or AWS with consent. */
export type TargetChoice = { target: 'local' } | { target: 'aws'; env: 'test' | 'staging' };

export interface OpenedSearch {
  search: SearchIndex;
  close(): Promise<void>;
}
export interface OpenedStores extends OpenedSearch {
  tracking: TrackingStore;
}

const awsSearchEnv = z.object({
  SPUR_OPENSEARCH_URL: z.url().startsWith('https://'),
  SPUR_AWS_REGION: z.string().min(1),
});

/**
 * The search index of a target: the local container (its template bootstrapped, as `pnpm dev`
 * does), or the managed domain with SigV4 from the default credential chain.
 */
export async function openSearch(
  choice: TargetChoice,
  env: Record<string, string | undefined>,
): Promise<OpenedSearch> {
  const close = async () => undefined;
  if (choice.target === 'local') {
    const transport = openSearchTransport(env.SPUR_OPENSEARCH_URL ?? 'http://127.0.0.1:9200');
    await bootstrapSearchIndex(transport, { replicas: 0 });
    return { search: new OpenSearchIndex({ transport }), close };
  }
  const parsed = awsSearchEnv.safeParse(env);
  if (!parsed.success) throw new Error('Set SPUR_OPENSEARCH_URL (https) and SPUR_AWS_REGION');
  const { SPUR_OPENSEARCH_URL: url, SPUR_AWS_REGION: region } = parsed.data;
  return {
    search: new OpenSearchIndex({ transport: openSearchTransport(url, { sigv4: { region } }) }),
    close,
  };
}

/** The tracking store and search index of a target, from the same variables as the API. */
export async function openStores(
  choice: TargetChoice,
  env: Record<string, string | undefined>,
): Promise<OpenedStores> {
  if (choice.target === 'local') {
    const set = await createLocalStackAdapters(env);
    return { tracking: set.tracking, search: set.search, close: () => set.close() };
  }
  const set = createAwsAdapters(env);
  return { tracking: set.tracking, search: set.search, close: async () => undefined };
}
