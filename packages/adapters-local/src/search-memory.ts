import type { ErrorCode } from '@spur/domain';
import type {
  ArtifactFilter,
  ArtifactIndexDoc,
  KindDirection,
  Page,
  PageRequest,
  PartnerCount,
  SearchIndex,
  StatsBucket,
  StatsResult,
  StatsSpec,
} from '@spur/ports';
import {
  buildBulkUpsert,
  compareSortKeys,
  decodeCursor,
  encodeCursor,
  filenameTokens,
  inPartnerIds,
  isChunkFile,
  type NormalizedFilter,
  normalizeFilter,
  normalizePage,
  normalizeStatsSpec,
  parseTenantId,
  refMatches,
  sortKeyOf,
  statsPartnerOf,
  toIndexDoc,
  topPartnerCounts,
} from '@spur/search';

/**
 * Memory SearchIndex with the OpenSearch adapter's semantics: the same normalized filter
 * (from @spur/search), newest-first order with an id tie-breaker, opaque `search_after`
 * cursors, external versioning, and UTC date histograms that leave out empty buckets.
 */
export class MemorySearchIndex implements SearchIndex {
  /** Documents per tenant: routing by tenant id, as in OpenSearch. */
  readonly #byTenant = new Map<string, Map<string, ArtifactIndexDoc>>();

  async upsert(docs: ArtifactIndexDoc[]): Promise<void> {
    // Same placement validation as the OpenSearch bulk body.
    buildBulkUpsert(docs);
    for (const doc of docs) {
      let tenant = this.#byTenant.get(doc.tenantId);
      if (tenant === undefined) {
        tenant = new Map();
        this.#byTenant.set(doc.tenantId, tenant);
      }
      const current = tenant.get(doc.id);
      // External versioning: only a strictly greater version replaces the stored document.
      if (current !== undefined && current.version >= doc.version) continue;
      tenant.set(doc.id, structuredClone(toIndexDoc(doc)));
    }
  }

  async query(
    tenantId: string,
    filter: ArtifactFilter,
    page: PageRequest,
  ): Promise<Page<ArtifactIndexDoc>> {
    const tenant = parseTenantId(tenantId);
    const f = normalizeFilter(filter);
    const p = normalizePage(page);
    const after = p.after === undefined ? undefined : decodeCursor(p.after);
    const matching = this.#docs(tenant)
      .filter((d) => matches(d, f))
      .sort((a, b) => compareSortKeys(sortKeyOf(a), sortKeyOf(b)));
    const rest =
      after === undefined
        ? matching
        : matching.filter((d) => compareSortKeys(sortKeyOf(d), after) > 0);
    const items = rest.slice(0, p.first);
    const last = items.at(-1);
    const result: Page<ArtifactIndexDoc> = {
      items: items.map((d) => structuredClone(d)),
      hasNextPage: rest.length > p.first,
      totalCount: matching.length,
    };
    if (last !== undefined) result.endCursor = encodeCursor(sortKeyOf(last));
    return result;
  }

  async aggregate(tenantId: string, spec: StatsSpec): Promise<StatsResult> {
    const tenant = parseTenantId(tenantId);
    const s = normalizeStatsSpec(spec);
    const from = Date.parse(s.from);
    const to = Date.parse(s.to);
    const byStart = new Map<number, StatsBucket>();
    const errorsByCode: Partial<Record<ErrorCode, number>> = {};
    const partners = new Map<string, PartnerCount>();
    for (const d of this.#docs(tenant)) {
      const at = Date.parse(d.createdAt);
      if (at < from || at >= to || !inPartnerIds(s.partnerIds, d)) continue;
      const startMs = floorUtc(at, s.bucket);
      let bucket = byStart.get(startMs);
      if (bucket === undefined) {
        bucket = {
          start: new Date(startMs).toISOString(),
          byStatus: {},
          byDirection: {},
          total: 0,
          byKindDirection: {},
          filesSent: 0,
          ackOverdue: 0,
        };
        byStart.set(startMs, bucket);
      }
      bucket.total += 1;
      bucket.byStatus[d.status] = (bucket.byStatus[d.status] ?? 0) + 1;
      bucket.byDirection[d.direction] = (bucket.byDirection[d.direction] ?? 0) + 1;
      if (d.kind === 'file' && d.direction === 'out' && d.stage === 'sent') bucket.filesSent += 1;
      if (d.ackState === 'overdue') bucket.ackOverdue += 1;
      if (d.error !== undefined) {
        errorsByCode[d.error.code] = (errorsByCode[d.error.code] ?? 0) + 1;
      }
      if (isChunkFile(d)) continue;
      const kd: KindDirection = `${d.kind}:${d.direction}`;
      bucket.byKindDirection[kd] = (bucket.byKindDirection[kd] ?? 0) + 1;
      const partnerId = statsPartnerOf(d);
      // REQ-SEC-015: a scoped breakdown names only partners in the scope.
      if (partnerId === undefined || !inPartnerIds(s.partnerIds, { fromPartnerId: partnerId })) {
        continue;
      }
      const c = partners.get(partnerId) ?? { partnerId, in: 0, out: 0, errors: 0 };
      c[d.direction] += 1;
      if (d.status === 'error') c.errors += 1;
      partners.set(partnerId, c);
    }
    const buckets = [...byStart.entries()].sort((a, b) => a[0] - b[0]).map(([, b]) => b);
    const result: StatsResult = { buckets, errorsByCode };
    if (s.topPartners !== undefined)
      result.byPartner = topPartnerCounts(partners.values(), s.topPartners);
    return result;
  }

  #docs(tenantId: string): ArtifactIndexDoc[] {
    return [...(this.#byTenant.get(tenantId)?.values() ?? [])];
  }
}

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

function floorUtc(ms: number, bucket: StatsSpec['bucket']): number {
  const size = bucket === 'hour' ? HOUR_MS : DAY_MS;
  return Math.floor(ms / size) * size;
}

function inList<T>(list: readonly T[] | undefined, value: T): boolean {
  return list === undefined || list.includes(value);
}

function equalsIfSet<T>(wanted: T | undefined, value: T | undefined): boolean {
  return wanted === undefined || wanted === value;
}

/** The in-memory reading of every `ArtifactFilter` field; mirrors query-builder.ts. */
function matches(d: ArtifactIndexDoc, f: NormalizedFilter): boolean {
  if (!f.includeChunks && isChunkFile(d)) return false;
  const at = Date.parse(d.createdAt);
  if (at < Date.parse(f.from) || at >= Date.parse(f.to)) return false;
  if (!equalsIfSet(f.kind, d.kind) || !equalsIfSet(f.direction, d.direction)) return false;
  if (!inList(f.stage, d.stage) || !inList(f.status, d.status)) return false;
  if (!inList(f.ackState, d.ackState)) return false;
  if (!inPartnerIds(f.partnerIds, d)) return false;
  if (
    f.partnerId !== undefined &&
    d.fromPartnerId !== f.partnerId &&
    d.toPartnerId !== f.partnerId
  ) {
    return false;
  }
  if (!equalsIfSet(f.routeId, d.routeId) || !equalsIfSet(f.channelId, d.channelId)) return false;
  if (!equalsIfSet(f.messageType, d.messageType) || !equalsIfSet(f.test, d.test)) return false;
  if (f.businessRef !== undefined && !refMatches(f.businessRef, d.businessRef)) return false;
  if (f.controlRef !== undefined && !refMatches(f.controlRef, d.controlRef)) return false;
  if (f.filenameTokens !== undefined) {
    const tokens = new Set(filenameTokens(d.filename ?? ''));
    if (!f.filenameTokens.every((t) => tokens.has(t))) return false;
  }
  return true;
}
