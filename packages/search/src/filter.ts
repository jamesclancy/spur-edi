import {
  type AckState,
  ackStateSchema,
  artifactKindSchema,
  directionSchema,
  SpurError,
  type Stage,
  type Status,
  stageSchema,
  statusSchema,
} from '@spur/domain';
import type { ArtifactFilter, ArtifactIndexDoc, PageRequest, StatsSpec } from '@spur/ports';
import { z } from 'zod';

// Boundary validation for the SearchIndex inputs (AGENTS.md: Zod at the boundary). Both the
// OpenSearch query builder and the memory adapter read the normalized form below, so the two
// adapters interpret every filter field the same way.

export const DEFAULT_PAGE_SIZE = 50;
export const MAX_PAGE_SIZE = 500;
/** CR-090: the most partner ids a scope filter may carry (REQ-SEC-015). */
export const MAX_PARTNER_IDS = 500;

/**
 * A scope's partner ids. An empty list is kept, unlike the other list fields: it matches
 * nothing, so a scope can never widen to the whole tenant.
 */
const partnerIdsSchema = z.array(z.string().min(1)).max(MAX_PARTNER_IDS);

/** Filename tokens: runs of letters and digits, lower case. Matches the template analyzer. */
export function filenameTokens(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter((t) => t.length > 0);
}

/** A case-insensitive reference match: exact, or prefix when the input ends with `*`. */
export interface RefMatch {
  /** Lower case, without the trailing `*`. */
  value: string;
  prefix: boolean;
}

// SPEC-Q-026: "case-insensitive exact or prefix match" read as exact by default and prefix
// only when the value ends with `*`, the narrower reading.
export function parseRef(raw: string): RefMatch {
  const prefix = raw.endsWith('*');
  return { value: (prefix ? raw.slice(0, -1) : raw).toLowerCase(), prefix };
}

export function refMatches(match: RefMatch, stored: string | undefined): boolean {
  if (stored === undefined) return false;
  const value = stored.toLowerCase();
  return match.prefix ? value.startsWith(match.value) : value === match.value;
}

const instant = z.iso.datetime({ offset: true }).transform((s) => new Date(s).toISOString());
const refText = z
  .string()
  .min(1)
  .refine((s) => s !== '*', 'a prefix needs at least one character before *');

export const artifactFilterSchema = z
  .object({
    kind: artifactKindSchema.optional(),
    direction: directionSchema.optional(),
    stage: z.array(stageSchema).optional(),
    status: z.array(statusSchema).optional(),
    partnerId: z.string().min(1).optional(),
    routeId: z.string().min(1).optional(),
    channelId: z.string().min(1).optional(),
    messageType: z.string().min(1).optional(),
    businessRef: refText.optional(),
    controlRef: refText.optional(),
    filename: z
      .string()
      .refine((s) => filenameTokens(s).length > 0, 'needs at least one letter or digit')
      .optional(),
    test: z.boolean().optional(),
    ackState: z.array(ackStateSchema).optional(),
    from: instant,
    to: instant,
    includeChunks: z.boolean().optional(),
    partnerIds: partnerIdsSchema.optional(),
  })
  .strict()
  .refine((f) => f.from < f.to, { message: 'from must be before to', path: ['to'] });

export const pageRequestSchema = z
  .object({
    first: z.number().int().min(1).max(MAX_PAGE_SIZE).optional(),
    after: z.string().min(1).optional(),
  })
  .strict();

/** Most partners `StatsSpec.topPartners` may ask for (CR-033). */
export const MAX_TOP_PARTNERS = 50;

export const statsSpecSchema = z
  .object({
    from: instant,
    to: instant,
    bucket: z.enum(['hour', 'day']),
    topPartners: z.number().int().min(1).max(MAX_TOP_PARTNERS).optional(),
    partnerIds: partnerIdsSchema.optional(),
  })
  .strict()
  .refine((s) => s.from < s.to, { message: 'from must be before to', path: ['to'] });

export const tenantIdSchema = z.string().min(1);

/** An `ArtifactFilter` after validation; empty arrays mean "no constraint". */
export interface NormalizedFilter {
  kind?: ArtifactFilter['kind'];
  direction?: ArtifactFilter['direction'];
  stage?: Stage[];
  status?: Status[];
  partnerId?: string;
  routeId?: string;
  channelId?: string;
  messageType?: string;
  businessRef?: RefMatch;
  controlRef?: RefMatch;
  /** Every token must occur in the filename. */
  filenameTokens?: string[];
  test?: boolean;
  ackState?: AckState[];
  /** ISO 8601 UTC, inclusive. */
  from: string;
  /** ISO 8601 UTC, exclusive. */
  to: string;
  /** False leaves chunk files out (CR-033). */
  includeChunks: boolean;
  /** The from or to partner must be one of these; an empty list matches nothing (REQ-SEC-015). */
  partnerIds?: string[];
}

export interface NormalizedPage {
  first: number;
  after?: string;
}

function invalid(what: string, error: z.ZodError): SpurError {
  // Paths and messages only: filter values can carry business references.
  const problems = error.issues.map((i) => `${i.path.join('.') || what}: ${i.message}`);
  // SPEC-Q-026: the catalogue has no code for an invalid API argument; FIELD_INVALID is the
  // closest existing code.
  return new SpurError('FIELD_INVALID', `Invalid ${what}: ${problems.join('; ')}`, {
    details: { problems },
  });
}

export function parseTenantId(tenantId: unknown): string {
  const parsed = tenantIdSchema.safeParse(tenantId);
  if (!parsed.success) throw invalid('tenant id', parsed.error);
  return parsed.data;
}

export function normalizeFilter(filter: ArtifactFilter): NormalizedFilter {
  const parsed = artifactFilterSchema.safeParse(filter);
  if (!parsed.success) throw invalid('artifact filter', parsed.error);
  const f = parsed.data;
  const out: NormalizedFilter = { from: f.from, to: f.to, includeChunks: f.includeChunks === true };
  if (f.kind !== undefined) out.kind = f.kind;
  if (f.direction !== undefined) out.direction = f.direction;
  if (f.stage !== undefined && f.stage.length > 0) out.stage = f.stage;
  if (f.status !== undefined && f.status.length > 0) out.status = f.status;
  if (f.partnerId !== undefined) out.partnerId = f.partnerId;
  if (f.routeId !== undefined) out.routeId = f.routeId;
  if (f.channelId !== undefined) out.channelId = f.channelId;
  if (f.messageType !== undefined) out.messageType = f.messageType;
  if (f.businessRef !== undefined) out.businessRef = parseRef(f.businessRef);
  if (f.controlRef !== undefined) out.controlRef = parseRef(f.controlRef);
  if (f.filename !== undefined) out.filenameTokens = filenameTokens(f.filename);
  if (f.test !== undefined) out.test = f.test;
  if (f.ackState !== undefined && f.ackState.length > 0) out.ackState = f.ackState;
  if (f.partnerIds !== undefined) out.partnerIds = f.partnerIds;
  return out;
}

/** REQ-SEC-015, Q-966: no scope, or a from or to partner in it; no partner is never in scope. */
export function inPartnerIds(
  partnerIds: readonly string[] | undefined,
  d: Pick<ArtifactIndexDoc, 'fromPartnerId' | 'toPartnerId'>,
): boolean {
  if (partnerIds === undefined) return true;
  const { fromPartnerId: from, toPartnerId: to } = d;
  return (
    (from !== undefined && partnerIds.includes(from)) ||
    (to !== undefined && partnerIds.includes(to))
  );
}

/**
 * A chunk file (Q-259, CR-033): an inbound `file` artifact with a parent. Root inbound files have
 * none, so these are the only inbound files that do.
 */
export function isChunkFile(
  d: Pick<ArtifactIndexDoc, 'kind' | 'direction' | 'parentIds'>,
): boolean {
  return d.kind === 'file' && d.direction === 'in' && d.parentIds.length > 0;
}

/** The partner a stats breakdown counts an artifact under (CR-033). */
export function statsPartnerOf(
  d: Pick<ArtifactIndexDoc, 'direction' | 'fromPartnerId' | 'toPartnerId'>,
): string | undefined {
  return d.direction === 'in' ? d.fromPartnerId : d.toPartnerId;
}

export function normalizePage(page: PageRequest): NormalizedPage {
  const parsed = pageRequestSchema.safeParse(page);
  if (!parsed.success) throw invalid('page request', parsed.error);
  const out: NormalizedPage = { first: parsed.data.first ?? DEFAULT_PAGE_SIZE };
  if (parsed.data.after !== undefined) out.after = parsed.data.after;
  return out;
}

export function normalizeStatsSpec(spec: StatsSpec): StatsSpec {
  const parsed = statsSpecSchema.safeParse(spec);
  if (!parsed.success) throw invalid('stats spec', parsed.error);
  return parsed.data;
}
