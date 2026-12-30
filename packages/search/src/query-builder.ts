import { ARTIFACT_KINDS, DIRECTIONS, ERROR_CODES, STATUSES } from '@spur/domain';
import type { ArtifactFilter, PageRequest, StatsSpec } from '@spur/ports';
import { decodeCursor } from './cursor.ts';
import {
  type NormalizedFilter,
  normalizeFilter,
  normalizePage,
  normalizeStatsSpec,
  parseTenantId,
  type RefMatch,
} from './filter.ts';
import { INDEX_PATTERN } from './index-name.ts';

// Every OpenSearch search request for artifacts is built here (REQ-SEC-001). Each exported
// builder ends in `tenantScoped`, the one place that adds the tenant term filter and sets the
// routing value to the tenant id (REQ-SRCH-002). test/query-builder.test.ts walks every export.

export type Clause = Record<string, unknown>;

export interface SearchRequest {
  /** Index pattern covering every monthly index. */
  index: string;
  /** Always the tenant id: documents are routed by tenant (section 7). */
  routing: string;
  body: {
    query: { bool: { filter: Clause[] } };
    [key: string]: unknown;
  };
}

/** Adds the tenant filter and routing. Every builder passes through here. */
function tenantScoped(
  tenantId: string,
  clauses: Clause[],
  rest: Record<string, unknown>,
): SearchRequest {
  const tenant = parseTenantId(tenantId);
  return {
    index: INDEX_PATTERN,
    routing: tenant,
    body: { ...rest, query: { bool: { filter: [{ term: { tenantId: tenant } }, ...clauses] } } },
  };
}

function createdAtRange(from: string, to: string): Clause {
  return { range: { createdAt: { gte: from, lt: to } } };
}

/** Matches chunk files (Q-259): inbound files with a parent (CR-033). */
const CHUNK_FILE: Clause = {
  bool: {
    filter: [
      { term: { kind: 'file' } },
      { term: { direction: 'in' } },
      { exists: { field: 'parentIds' } },
    ],
  },
};
const NOT_CHUNK_FILE: Clause = { bool: { must_not: [CHUNK_FILE] } };

/**
 * Partner terms read per direction for `topPartners`; the breakdown is exact while a tenant has
 * at most this many partners per direction in the window (CR-033).
 */
export const PARTNER_TERMS_SIZE = 1000;

function refClause(field: 'businessRef' | 'controlRef', match: RefMatch): Clause {
  // Values are lower-cased already; the keyword field has a lowercase normalizer.
  return match.prefix
    ? { prefix: { [field]: { value: match.value } } }
    : { term: { [field]: match.value } };
}

/**
 * REQ-SEC-015: the from or to partner is one of `partnerIds`, beside the tenant filter. An empty
 * list matches nothing; it never widens the query.
 */
function partnerScope(partnerIds: string[] | undefined): Clause[] {
  if (partnerIds === undefined) return [];
  return [
    {
      bool: {
        should: [{ terms: { fromPartnerId: partnerIds } }, { terms: { toPartnerId: partnerIds } }],
        minimum_should_match: 1,
      },
    },
  ];
}

/** One clause per filter field present; the tenant filter is added by `tenantScoped`. */
function filterClauses(f: NormalizedFilter): Clause[] {
  const clauses: Clause[] = partnerScope(f.partnerIds);
  if (f.kind !== undefined) clauses.push({ term: { kind: f.kind } });
  if (f.direction !== undefined) clauses.push({ term: { direction: f.direction } });
  if (f.stage !== undefined) clauses.push({ terms: { stage: f.stage } });
  if (f.status !== undefined) clauses.push({ terms: { status: f.status } });
  if (f.partnerId !== undefined) {
    clauses.push({
      bool: {
        should: [{ term: { fromPartnerId: f.partnerId } }, { term: { toPartnerId: f.partnerId } }],
        minimum_should_match: 1,
      },
    });
  }
  if (f.routeId !== undefined) clauses.push({ term: { routeId: f.routeId } });
  if (f.channelId !== undefined) clauses.push({ term: { channelId: f.channelId } });
  if (f.messageType !== undefined) clauses.push({ term: { messageType: f.messageType } });
  if (f.businessRef !== undefined) clauses.push(refClause('businessRef', f.businessRef));
  if (f.controlRef !== undefined) clauses.push(refClause('controlRef', f.controlRef));
  if (f.filenameTokens !== undefined) {
    clauses.push({ match: { filename: { query: f.filenameTokens.join(' '), operator: 'and' } } });
  }
  if (f.test !== undefined) clauses.push({ term: { test: f.test } });
  if (f.ackState !== undefined) clauses.push({ terms: { ackState: f.ackState } });
  if (!f.includeChunks) clauses.push(NOT_CHUNK_FILE);
  clauses.push(createdAtRange(f.from, f.to));
  return clauses;
}

/**
 * Search request for `SearchIndex.query`: newest first, ties broken by id, one extra hit to
 * tell whether another page follows. The cursor is the previous page's last sort values.
 */
export function buildQuery(
  tenantId: string,
  filter: ArtifactFilter,
  page: PageRequest = {},
): SearchRequest {
  const f = normalizeFilter(filter);
  const p = normalizePage(page);
  const rest: Record<string, unknown> = {
    size: p.first + 1,
    track_total_hits: true,
    sort: [{ createdAt: { order: 'desc' } }, { id: { order: 'desc' } }],
  };
  if (p.after !== undefined) rest.search_after = [...decodeCursor(p.after)];
  return tenantScoped(tenantId, filterClauses(f), rest);
}

function partnerTerms(
  direction: 'in' | 'out',
  field: 'fromPartnerId' | 'toPartnerId',
  partnerIds: string[] | undefined,
): Clause {
  // REQ-SEC-015: a scoped breakdown names only partners in the scope.
  const include = partnerIds === undefined ? {} : { include: partnerIds };
  return {
    filter: { bool: { filter: [{ term: { direction } }, NOT_CHUNK_FILE] } },
    aggs: {
      partners: {
        terms: { field, size: PARTNER_TERMS_SIZE, ...include },
        aggs: { errors: { filter: { term: { status: 'error' } } } },
      },
    },
  };
}

/**
 * Search request for `SearchIndex.aggregate`: a UTC date histogram on `createdAt` with counts
 * by status and direction per bucket, and counts by error code over the window (CR-001). Each
 * bucket also counts kind by direction without chunk files, sent outbound files and overdue
 * acknowledgements; `topPartners` adds per-partner counts (CR-033). Empty buckets are left out.
 */
export function buildStats(tenantId: string, spec: StatsSpec): SearchRequest {
  const s = normalizeStatsSpec(spec);
  const partners =
    s.topPartners === undefined
      ? {}
      : {
          partnersIn: partnerTerms('in', 'fromPartnerId', s.partnerIds),
          partnersOut: partnerTerms('out', 'toPartnerId', s.partnerIds),
        };
  const clauses = [...partnerScope(s.partnerIds), createdAtRange(s.from, s.to)];
  return tenantScoped(tenantId, clauses, {
    size: 0,
    track_total_hits: false,
    aggs: {
      ...partners,
      buckets: {
        date_histogram: {
          field: 'createdAt',
          calendar_interval: s.bucket === 'hour' ? '1h' : '1d',
          time_zone: 'UTC',
          min_doc_count: 1,
        },
        aggs: {
          byStatus: { terms: { field: 'status', size: STATUSES.length } },
          byDirection: { terms: { field: 'direction', size: DIRECTIONS.length } },
          byKind: {
            filter: NOT_CHUNK_FILE,
            aggs: {
              kinds: {
                terms: { field: 'kind', size: ARTIFACT_KINDS.length },
                aggs: { directions: { terms: { field: 'direction', size: DIRECTIONS.length } } },
              },
            },
          },
          filesSent: {
            filter: {
              bool: {
                filter: [
                  { term: { kind: 'file' } },
                  { term: { direction: 'out' } },
                  { term: { stage: 'sent' } },
                ],
              },
            },
          },
          ackOverdue: { filter: { term: { ackState: 'overdue' } } },
        },
      },
      errorsByCode: { terms: { field: 'error.code', size: ERROR_CODES.length } },
    },
  });
}
