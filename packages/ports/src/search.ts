import type { AckState, ArtifactKind, Direction, ErrorCode, Stage, Status } from '@spur/domain';
import type { Artifact } from './tracking.ts';

/** The artifact item without payload refs or lease, as indexed (section 7 search index). */
export type ArtifactIndexDoc = Omit<Artifact, 'blob' | 'tree' | 'leaseUntil'>;

/** GraphQL `ArtifactFilter` (section 13); the tenant id is passed separately. */
export interface ArtifactFilter {
  kind?: ArtifactKind;
  direction?: Direction;
  stage?: Stage[];
  status?: Status[];
  partnerId?: string;
  routeId?: string;
  channelId?: string;
  messageType?: string;
  businessRef?: string;
  controlRef?: string;
  filename?: string;
  test?: boolean;
  ackState?: AckState[];
  /** ISO 8601 instants, inclusive `from`, exclusive `to`. */
  from: string;
  to: string;
  /**
   * Include chunk files (Q-259: `file` artifacts with direction `in` and a parent). Default false:
   * `query` leaves them out. Trace and lineage reads use the tracking store and always see them
   * (CR-033).
   */
  includeChunks?: boolean;
  /** Matches artifacts whose from or to partner is one of these (scope, REQ-SEC-015). At most 500. */
  partnerIds?: string[];
}

export interface PageRequest {
  first?: number;
  after?: string;
}

export interface Page<T> {
  items: T[];
  endCursor?: string;
  hasNextPage: boolean;
  totalCount?: number;
}

export interface StatsSpec {
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  /** When set (1 to 50), `StatsResult.byPartner` holds the top N partners by artifact count (CR-033). */
  topPartners?: number;
  /** Counts only artifacts whose from or to partner is one of these. At most 500. */
  partnerIds?: string[];
}

/** `<kind>:<direction>`, for example `file:in` (CR-033). */
export type KindDirection = `${ArtifactKind}:${Direction}`;

export interface StatsBucket {
  start: string;
  byStatus: Partial<Record<Status, number>>;
  byDirection: Partial<Record<Direction, number>>;
  total: number;
  /** Counts keyed `<kind>:<direction>`. Chunk files (Q-259) are not counted (CR-033). */
  byKindDirection: Partial<Record<KindDirection, number>>;
  /** Outbound files created in this bucket whose stage is `sent` (CR-033). */
  filesSent: number;
  /** Artifacts created in this bucket whose `ackState` is `overdue` (CR-033). */
  ackOverdue: number;
}

/** One partner's counts over the whole window (CR-033). */
export interface PartnerCount {
  partnerId: string;
  in: number;
  out: number;
  errors: number;
}

export interface StatsResult {
  buckets: StatsBucket[];
  /** Artifacts created in [from, to) that carry an error, counted by `error.code` (CR-001). */
  errorsByCode: Partial<Record<ErrorCode, number>>;
  /**
   * Present only when `StatsSpec.topPartners` is set; ordered by `in + out`, descending. The
   * partner of an inbound artifact is `fromPartnerId`, of an outbound one `toPartnerId`; chunk
   * files are not counted (CR-033).
   */
  byPartner?: PartnerCount[];
}

export interface SearchIndex {
  // OpenSearch in AWS and locally; memory for unit tests
  upsert(docs: ArtifactIndexDoc[]): Promise<void>;
  query(
    tenantId: string,
    filter: ArtifactFilter,
    page: PageRequest,
  ): Promise<Page<ArtifactIndexDoc>>;
  aggregate(tenantId: string, spec: StatsSpec): Promise<StatsResult>;
}
