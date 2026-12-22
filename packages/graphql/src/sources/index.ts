import type { PresignPutMetaLike } from '@spur/domain';
import DataLoader from 'dataloader';
import type {
  ApiKeyRec,
  ChannelRec,
  CodeListRec,
  EnvelopeProfileRec,
  GrammarRec,
  MappingRec,
  MappingVersionRec,
  MembershipRec,
  PartnerGroupRec,
  PartnerRec,
  RouteRec,
  RuleRec,
  RunRec,
  TenantRec,
  UserRec,
} from '../records.ts';

// Batch methods return one entry per id, in order, with null for an id that is missing or not
// visible in the request's tenant. List relations return one (possibly empty) list per id.

/** Identity area (WP-501): users, tenants and the caller's memberships. */
export interface IdentitySource {
  getUsers(ids: readonly string[]): Promise<(UserRec | null)[]>;
  getTenants(ids: readonly string[]): Promise<(TenantRec | null)[]>;
  /** Every membership of the user across tenants (Q-070); the API allows only the caller. */
  membershipsOfUser(userId: string): Promise<MembershipRec[]>;
}

export interface PartnersSource {
  getPartners(ids: readonly string[]): Promise<(PartnerRec | null)[]>;
  getPartnerGroups(ids: readonly string[]): Promise<(PartnerGroupRec | null)[]>;
  getEnvelopeProfiles(ids: readonly string[]): Promise<(EnvelopeProfileRec | null)[]>;
  /** The groups each partner belongs to (`Partner.groups`). */
  groupsOfPartners(partnerIds: readonly string[]): Promise<PartnerGroupRec[][]>;
  /** The envelope profiles of each partner (`Partner.envelopeProfiles`). */
  envelopeProfilesOfPartners(partnerIds: readonly string[]): Promise<EnvelopeProfileRec[][]>;
}

export interface ChannelsSource {
  getChannels(ids: readonly string[]): Promise<(ChannelRec | null)[]>;
}

export interface RoutesSource {
  getRoutes(ids: readonly string[]): Promise<(RouteRec | null)[]>;
}

export interface RulesSource {
  getRules(ids: readonly string[]): Promise<(RuleRec | null)[]>;
}

export interface GrammarsSource {
  getGrammars(ids: readonly string[]): Promise<(GrammarRec | null)[]>;
}

export interface MappingsSource {
  getMappings(ids: readonly string[]): Promise<(MappingRec | null)[]>;
  getMappingVersions(ids: readonly string[]): Promise<(MappingVersionRec | null)[]>;
}

export interface CodeListsSource {
  getCodeLists(ids: readonly string[]): Promise<(CodeListRec | null)[]>;
}

/** Counters (WP-502 adds the tracking-store reads and resets); no relation needs a batch yet. */
export type CountersSource = Record<never, never>;

/** Artifacts and runs (WP-504 adds artifact reads from the tracking store and search index). */
export interface RunsSource {
  getRuns(ids: readonly string[]): Promise<(RunRec | null)[]>;
}

/** Dashboard statistics (WP-505 adds the search-index reads); no relation needs a batch. */
export type StatsSource = Record<never, never>;

export interface AdminSource {
  getApiKeys(ids: readonly string[]): Promise<(ApiKeyRec | null)[]>;
}

/** Upload staging (REQ-API-005, Q-073). */
export interface UploadsSource {
  /**
   * A presigned PUT URL for a staging key, signed with the headers of `meta` (CR-025). The
   * filename is object metadata only, never part of the key. `meta` has the shape of the
   * BlobStore port's `PresignPutMeta`.
   */
  presignPut(key: string, ttlSeconds: number, meta: PresignPutMetaLike): Promise<string>;
}

/**
 * The data-source seam: one sub-interface per area. WP-501 and WP-513 add identity and uploads;
 * WP-517 adds every other area with the batch methods the loaders need. WP-502 to WP-505 add
 * their own read and write methods, the real implementations, and move their resolvers off
 * `ctx.data`.
 */
export interface Sources {
  identity: IdentitySource;
  partners: PartnersSource;
  channels: ChannelsSource;
  routes: RoutesSource;
  rules: RulesSource;
  grammars: GrammarsSource;
  mappings: MappingsSource;
  codeLists: CodeListsSource;
  counters: CountersSource;
  runs: RunsSource;
  stats: StatsSource;
  admin: AdminSource;
  uploads: UploadsSource;
}

/** Per-request DataLoaders, each over a batch method of its source (REQ-API-007). */
export interface Loaders {
  user: DataLoader<string, UserRec | null>;
  tenant: DataLoader<string, TenantRec | null>;
  partner: DataLoader<string, PartnerRec | null>;
  partnerGroup: DataLoader<string, PartnerGroupRec | null>;
  envelopeProfile: DataLoader<string, EnvelopeProfileRec | null>;
  /** Groups of a partner, keyed by partner id. */
  groupsOfPartner: DataLoader<string, PartnerGroupRec[]>;
  /** Envelope profiles of a partner, keyed by partner id. */
  envelopeProfilesOfPartner: DataLoader<string, EnvelopeProfileRec[]>;
  channel: DataLoader<string, ChannelRec | null>;
  route: DataLoader<string, RouteRec | null>;
  grammar: DataLoader<string, GrammarRec | null>;
  mapping: DataLoader<string, MappingRec | null>;
  mappingVersion: DataLoader<string, MappingVersionRec | null>;
  run: DataLoader<string, RunRec | null>;
}

/** New loaders for one request; never share them between requests. */
export function createLoaders(sources: Sources): Loaders {
  const { identity, partners } = sources;
  return {
    user: new DataLoader((ids) => identity.getUsers(ids)),
    tenant: new DataLoader((ids) => identity.getTenants(ids)),
    partner: new DataLoader((ids) => partners.getPartners(ids)),
    partnerGroup: new DataLoader((ids) => partners.getPartnerGroups(ids)),
    envelopeProfile: new DataLoader((ids) => partners.getEnvelopeProfiles(ids)),
    groupsOfPartner: new DataLoader((ids) => partners.groupsOfPartners(ids)),
    envelopeProfilesOfPartner: new DataLoader((ids) => partners.envelopeProfilesOfPartners(ids)),
    channel: new DataLoader((ids) => sources.channels.getChannels(ids)),
    route: new DataLoader((ids) => sources.routes.getRoutes(ids)),
    grammar: new DataLoader((ids) => sources.grammars.getGrammars(ids)),
    mapping: new DataLoader((ids) => sources.mappings.getMappings(ids)),
    mappingVersion: new DataLoader((ids) => sources.mappings.getMappingVersions(ids)),
    run: new DataLoader((ids) => sources.runs.getRuns(ids)),
  };
}

/** A nullable relation through a loader: null id, or a missing record, gives null. */
export function loadOrNull<T>(
  loader: DataLoader<string, T | null>,
  id: string | null,
): Promise<T | null> {
  return id === null ? Promise.resolve(null) : loader.load(id);
}

/** Records of a list relation through a loader, skipping ids that are missing. */
export async function loadAll<T>(
  loader: DataLoader<string, T | null>,
  ids: readonly string[],
): Promise<T[]> {
  const found = await loader.loadMany(ids);
  const records: T[] = [];
  for (const r of found) {
    if (r instanceof Error) throw r;
    if (r !== null) records.push(r);
  }
  return records;
}

/** A nullable user relation through the request's user loader. */
export function userOrNull(ctx: { loaders: Loaders }, id: string | null): Promise<UserRec | null> {
  return loadOrNull(ctx.loaders.user, id);
}
