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
}

export interface StatsBucket {
  start: string;
  byStatus: Partial<Record<Status, number>>;
  byDirection: Partial<Record<Direction, number>>;
  total: number;
}

export interface StatsResult {
  buckets: StatsBucket[];
  /** Artifacts created in [from, to) that carry an error, counted by `error.code` (CR-001). */
  errorsByCode: Partial<Record<ErrorCode, number>>;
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
