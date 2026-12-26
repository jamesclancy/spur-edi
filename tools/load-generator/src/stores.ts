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

/** A target the guard will not open; the command exits 2 with this message. */
export class RefusedTarget extends Error {}

const PRODUCTION = /spur-(prod|production)-/i;
const QUEUE_URLS = [
  'SPUR_SQS_INGEST_URL',
  'SPUR_SQS_PROCESS_URL',
  'SPUR_SQS_FLUSH_URL',
  'SPUR_SQS_DELIVER_URL',
  'SPUR_SQS_LARGE_URL',
] as const;

const lastSegment = (url: string): string => {
  try {
    return new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
  } catch {
    return '';
  }
};
const hostOf = (url: string): string => {
  try {
    return new URL(url).hostname;
  } catch {
    return '';
  }
};

/**
 * Binds `--env` to the resources the variables name (Q-690): the CDK names them `spur-<env>-…`
 * (`spur-<env>-tracking`, `spur-<env>-payloads`, `spur-<env>-<queue>`, the `spur-<env>-search`
 * domain), so every resource variable that is set must carry the chosen environment, and the ones
 * this command uses must be set. A production name is refused whatever `--env` says.
 */
export function guardAwsResources(
  env: Record<string, string | undefined>,
  name: 'test' | 'staging',
  required: readonly string[],
): void {
  const prefix = `spur-${name}-`;
  const checks: Record<string, (value: string) => boolean> = {
    SPUR_DYNAMODB_TABLE: (v) => v === `${prefix}tracking`,
    SPUR_S3_BUCKET: (v) => v.startsWith(prefix),
    SPUR_OPENSEARCH_URL: (v) => {
      const label = hostOf(v).split('.')[0] ?? '';
      return [prefix, `search-${prefix}`, `vpc-${prefix}`].some((p) => label.startsWith(p));
    },
    ...Object.fromEntries(
      QUEUE_URLS.map((k) => [k, (v: string) => lastSegment(v).startsWith(prefix)]),
    ),
  };
  const refused: string[] = [];
  for (const [key, ok] of Object.entries(checks)) {
    const value = env[key];
    if (value === undefined || value === '') {
      if (required.includes(key)) refused.push(`${key} is not set`);
      continue;
    }
    if (PRODUCTION.test(value)) refused.push(`${key} names a production resource`);
    else if (!ok(value)) refused.push(`${key} is not a ${prefix}… resource`);
  }
  const declared = env.SPUR_ENV;
  if (declared !== undefined && declared !== '' && declared !== name) {
    refused.push(`SPUR_ENV is ${/^prod/i.test(declared) ? 'production' : 'another environment'}`);
  }
  if (refused.length > 0) {
    throw new RefusedTarget(
      `Refused: --env ${name} does not match the resources (${refused.join('; ')}); never production (Q-690)`,
    );
  }
}

/** The local stack only: a non-loopback search endpoint needs --target aws and its guard. */
function guardLocalSearch(url: string): void {
  const host = hostOf(url);
  const loopback =
    host === 'localhost' || host === '[::1]' || host === '::1' || /^127\./.test(host);
  if (!loopback) {
    throw new RefusedTarget(
      'Refused: --target local reads only a loopback SPUR_OPENSEARCH_URL; use --target aws --env test|staging --confirm',
    );
  }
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
    const url = env.SPUR_OPENSEARCH_URL ?? 'http://127.0.0.1:9200';
    guardLocalSearch(url);
    const transport = openSearchTransport(url);
    await bootstrapSearchIndex(transport, { replicas: 0 });
    return { search: new OpenSearchIndex({ transport }), close };
  }
  guardAwsResources(env, choice.env, ['SPUR_OPENSEARCH_URL']);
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
    guardLocalSearch(env.SPUR_OPENSEARCH_URL ?? 'http://127.0.0.1:9200');
    const set = await createLocalStackAdapters(env);
    return { tracking: set.tracking, search: set.search, close: () => set.close() };
  }
  guardAwsResources(env, choice.env, [
    'SPUR_DYNAMODB_TABLE',
    'SPUR_S3_BUCKET',
    'SPUR_OPENSEARCH_URL',
    ...QUEUE_URLS.filter((k) => k !== 'SPUR_SQS_LARGE_URL'),
  ]);
  const set = createAwsAdapters(env);
  return { tracking: set.tracking, search: set.search, close: async () => undefined };
}
