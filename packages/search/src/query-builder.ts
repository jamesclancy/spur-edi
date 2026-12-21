import { DIRECTIONS, ERROR_CODES, STATUSES } from '@spur/domain';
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

function refClause(field: 'businessRef' | 'controlRef', match: RefMatch): Clause {
  // Values are lower-cased already; the keyword field has a lowercase normalizer.
  return match.prefix
    ? { prefix: { [field]: { value: match.value } } }
    : { term: { [field]: match.value } };
}

/** One clause per filter field present; the tenant filter is added by `tenantScoped`. */
function filterClauses(f: NormalizedFilter): Clause[] {
  const clauses: Clause[] = [];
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

/**
 * Search request for `SearchIndex.aggregate`: a UTC date histogram on `createdAt` with counts
 * by status and direction per bucket, and counts by error code over the window (CR-001).
 * Empty buckets are left out.
 */
export function buildStats(tenantId: string, spec: StatsSpec): SearchRequest {
  const s = normalizeStatsSpec(spec);
  return tenantScoped(tenantId, [createdAtRange(s.from, s.to)], {
    size: 0,
    track_total_hits: false,
    aggs: {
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
        },
      },
      errorsByCode: { terms: { field: 'error.code', size: ERROR_CODES.length } },
    },
  });
}
