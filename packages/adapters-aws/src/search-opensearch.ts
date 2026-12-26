import { setTimeout as sleep } from 'node:timers/promises';
import { fromNodeProviderChain } from '@aws-sdk/credential-providers';
import { Client } from '@opensearch-project/opensearch';
import { AwsSigv4Signer } from '@opensearch-project/opensearch/aws-v3';
import { SpurError } from '@spur/domain';
import type {
  ArtifactFilter,
  ArtifactIndexDoc,
  Page,
  PageRequest,
  SearchIndex,
  StatsResult,
  StatsSpec,
} from '@spur/ports';
import {
  buildBulkUpsert,
  buildIndexTemplate,
  buildIsmPolicy,
  buildQuery,
  buildStats,
  DEFAULT_METADATA_RETENTION_DAYS,
  INDEX_TEMPLATE_NAME,
  ISM_POLICY_ID,
  normalizePage,
  parseSearchResponse,
  parseStatsResponse,
  type SearchRequest,
} from '@spur/search';
import { z } from 'zod';

/** The part of the OpenSearch client this adapter uses; a test can pass a fake. */
export interface OpenSearchTransport {
  request(
    params: {
      method: string;
      path: string;
      body?: Record<string, unknown>;
      bulkBody?: Record<string, unknown>[];
      querystring?: Record<string, string | number | boolean>;
    },
    options?: { ignore?: number[] },
  ): Promise<{ body: unknown; statusCode: number | null }>;
}

export interface OpenSearchIndexOptions {
  /** Endpoint, for example `http://127.0.0.1:9200`; ignored when `transport` is given. */
  node?: string;
  transport?: OpenSearchTransport;
  /**
   * Refresh after each bulk write so the documents are searchable when `upsert` resolves.
   * Tests and the local runner turn it on; the indexer leaves it off (section 7 lag budget).
   */
  refresh?: boolean | 'wait_for';
}

const optionsSchema = z.object({
  node: z.url().optional(),
  refresh: z.union([z.boolean(), z.literal('wait_for')]).optional(),
});

/** AWS credentials as the SigV4 signer reads them. */
export interface SigV4Credentials {
  accessKeyId: string;
  secretAccessKey: string;
  sessionToken?: string;
  expiration?: Date;
}

export interface OpenSearchTransportOptions {
  /**
   * Signs every request with SigV4 for the managed domain (ADR-005). Credentials come from the
   * default provider chain unless `getCredentials` is given (tests). Unsigned when absent, as the
   * local container expects.
   */
  sigv4?: {
    region: string;
    service?: 'es';
    getCredentials?: () => Promise<SigV4Credentials>;
  };
}

/** Builds the client transport for an endpoint, signed when `options.sigv4` is set. */
export function openSearchTransport(
  node: string,
  options: OpenSearchTransportOptions = {},
): OpenSearchTransport {
  const { sigv4 } = options;
  if (sigv4 === undefined) return new Client({ node }).transport as unknown as OpenSearchTransport;
  if (!/^[a-z]{2}(-[a-z]+)+-\d+$/.test(sigv4.region)) {
    throw new SpurError('CONFIG_INVALID', 'OpenSearch SigV4 needs an AWS region', {
      details: { region: sigv4.region },
    });
  }
  const signer = AwsSigv4Signer({
    region: sigv4.region,
    service: sigv4.service ?? 'es',
    getCredentials: sigv4.getCredentials ?? fromNodeProviderChain(),
  });
  return new Client({ ...signer, node }).transport as unknown as OpenSearchTransport;
}

const bulkResponseSchema = z.object({
  errors: z.boolean(),
  items: z.array(
    z.record(
      z.string(),
      z.object({ status: z.number().int(), error: z.object({ type: z.string() }).optional() }),
    ),
  ),
});

/** HTTP 409 on an external-version write: the index already holds this or a newer version. */
const VERSION_CONFLICT = 409;

function failure(operation: string, error: unknown): SpurError {
  if (error instanceof SpurError) return error;
  // Status and error type only: messages can echo request bodies.
  const meta = error as { name?: unknown; meta?: { statusCode?: unknown } };
  return new SpurError('INTERNAL', `OpenSearch ${operation} failed`, {
    details: {
      operation,
      errorName: typeof meta.name === 'string' ? meta.name : 'unknown',
      statusCode: typeof meta.meta?.statusCode === 'number' ? meta.meta.statusCode : null,
    },
  });
}

/**
 * SearchIndex on OpenSearch (section 7). Requests come from the @spur/search builders, which add
 * the tenant filter and routing (REQ-SRCH-002); writes use external versioning from the item's
 * `version` and land in the monthly index for `createdAt`.
 */
export class OpenSearchIndex implements SearchIndex {
  readonly #transport: OpenSearchTransport;
  readonly #refresh: boolean | 'wait_for';

  constructor(options: OpenSearchIndexOptions) {
    const parsed = optionsSchema.safeParse({ node: options.node, refresh: options.refresh });
    if (!parsed.success || (options.transport === undefined && parsed.data.node === undefined)) {
      throw new SpurError('CONFIG_INVALID', 'OpenSearchIndex needs a node URL or a transport', {
        details: {
          problems: parsed.success
            ? ['node: required']
            : parsed.error.issues.map((i) => i.path.join('.')),
        },
      });
    }
    this.#transport = options.transport ?? openSearchTransport(parsed.data.node as string);
    this.#refresh = parsed.data.refresh ?? false;
  }

  async upsert(docs: ArtifactIndexDoc[]): Promise<void> {
    if (docs.length === 0) return;
    const bulkBody = buildBulkUpsert(docs);
    let body: unknown;
    try {
      const querystring: Record<string, string | boolean> = {};
      if (this.#refresh !== false) querystring.refresh = this.#refresh;
      ({ body } = await this.#transport.request({
        method: 'POST',
        path: '/_bulk',
        bulkBody,
        querystring,
      }));
    } catch (error) {
      throw failure('bulk', error);
    }
    const parsed = bulkResponseSchema.safeParse(body);
    if (!parsed.success) throw failure('bulk', new Error('unexpected bulk response'));
    if (!parsed.data.errors) return;
    // Bulk results come in request order, one per document.
    const failed = parsed.data.items
      .flatMap((item, i) => Object.values(item).map((r) => ({ ...r, id: docs[i]?.id })))
      .filter((r) => r.status >= 300 && r.status !== VERSION_CONFLICT);
    if (failed.length > 0) {
      throw new SpurError(
        'INTERNAL',
        `OpenSearch rejected ${failed.length} of ${docs.length} documents`,
        {
          details: {
            operation: 'bulk',
            // The indexer reads this to report only these records as failed (WP-312).
            failedIds: failed.flatMap((r) => r.id ?? []),
            failures: failed
              .slice(0, 10)
              .map((r) => ({ status: r.status, type: r.error?.type ?? 'unknown' })),
          },
        },
      );
    }
  }

  async query(
    tenantId: string,
    filter: ArtifactFilter,
    page: PageRequest,
  ): Promise<Page<ArtifactIndexDoc>> {
    const request = buildQuery(tenantId, filter, page);
    const body = await this.#search('search', request);
    return parseSearchResponse(body, normalizePage(page).first);
  }

  async aggregate(tenantId: string, spec: StatsSpec): Promise<StatsResult> {
    const body = await this.#search('aggregate', buildStats(tenantId, spec));
    return parseStatsResponse(body, spec.topPartners);
  }

  async #search(operation: string, request: SearchRequest): Promise<unknown> {
    try {
      const response = await this.#transport.request({
        method: 'POST',
        path: `/${request.index}/_search`,
        body: request.body,
        querystring: {
          routing: request.routing,
          ignore_unavailable: true,
          allow_no_indices: true,
        },
      });
      return response.body;
    } catch (error) {
      throw failure(operation, error);
    }
  }
}

export interface SearchBootstrapOptions {
  /** REQ-BLOB-003 metadata retention in days; default 400. */
  retentionDays?: number;
  shards?: number;
  replicas?: number;
  /** How long to wait for the retention policy to be written and readable. Default 20 s. */
  policyTimeoutMs?: number;
}

const policyStateSchema = z.object({ _seq_no: z.number().int(), _primary_term: z.number().int() });

const POLICY_FIRST_DELAY_MS = 50;
const POLICY_MAX_DELAY_MS = 1_000;

/**
 * Writes the ISM policy and returns once it is readable. Processes that start together race: while
 * one creates the policy index, OpenSearch answers the others 503 on a read and 409 on a write.
 * The client's own retries end within milliseconds, so this waits with a backoff and starts over
 * from the read, because a 409 does not mean that the other process's write succeeded.
 */
async function installPolicy(
  transport: OpenSearchTransport,
  body: Record<string, unknown>,
  timeoutMs: number,
): Promise<void> {
  const path = `/_plugins/_ism/policies/${ISM_POLICY_ID}`;
  const deadline = performance.now() + timeoutMs;
  let delay = POLICY_FIRST_DELAY_MS;
  let written = false;
  for (;;) {
    const read = await transport.request({ method: 'GET', path }, { ignore: [404, 503] });
    let { statusCode } = read;
    if (statusCode !== 503) {
      const state = policyStateSchema.safeParse(read.body);
      if (written && state.success) return;
      if (!written) {
        const querystring = state.success
          ? { if_seq_no: state.data._seq_no, if_primary_term: state.data._primary_term }
          : undefined;
        ({ statusCode } = await transport.request(
          { method: 'PUT', path, body, ...(querystring === undefined ? {} : { querystring }) },
          { ignore: [409, 503] },
        ));
        written = statusCode !== 409 && statusCode !== 503;
        if (written) continue;
      }
    }
    if (performance.now() + delay > deadline) {
      throw Object.assign(new Error('policy not ready'), {
        name: 'PolicyNotReady',
        meta: { statusCode },
      });
    }
    await sleep(delay);
    delay = Math.min(delay * 2, POLICY_MAX_DELAY_MS);
  }
}

/**
 * Installs the artifact index template and the ISM retention policy (local stack and tests;
 * the managed domain is provisioned by WP-604). Safe to run repeatedly and from several processes
 * at once: both are replaced.
 */
export async function bootstrapSearchIndex(
  transport: OpenSearchTransport,
  options: SearchBootstrapOptions = {},
): Promise<void> {
  const template = buildIndexTemplate({
    ...(options.shards === undefined ? {} : { shards: options.shards }),
    ...(options.replicas === undefined ? {} : { replicas: options.replicas }),
  });
  const policy = buildIsmPolicy(options.retentionDays ?? DEFAULT_METADATA_RETENTION_DAYS);
  try {
    await transport.request({
      method: 'PUT',
      path: `/_index_template/${INDEX_TEMPLATE_NAME}`,
      body: template,
    });
    await installPolicy(transport, policy, options.policyTimeoutMs ?? 20_000);
  } catch (error) {
    throw failure('bootstrap', error);
  }
}
