import { createHmac, randomBytes } from 'node:crypto';
import type { Principal } from './builder.ts';
import { forbidden } from './errors.ts';
import type { ArtifactRec } from './records.ts';
import type { ActionsSource, RunsSource, Sources, StatsSource } from './sources/index.ts';

// REQ-SEC-015, CR-090, Q-966 (WP-806): the one place that applies a principal's partner scope to
// the monitoring sources. `createContext` wraps every request's sources here, so no resolver
// tests the scope on its own, and every source behind the seam (the tracking store and search
// index in the API, the mock world in `pnpm api:mock`) gets the same rules:
// - lists and counts pass the scope to the search index as `partnerIds`, so paging and totals
//   are computed on the scoped set in the query, never by filtering a page afterwards;
// - single reads, lineage, events and payload reads drop an artifact outside the scope, so it
//   reads exactly like another tenant's id (null, or NOT_FOUND where the resolver needs it);
// - bulk actions act only on artifacts in scope, and answer for the others exactly what they
//   answer for an id that does not exist in the tenant.

/** The partners a principal may see and act on; undefined is the whole tenant. */
export type PartnerScope = readonly string[] | undefined;

/** Q-966: an artifact is in scope when its sender or receiver is; one with no partner never is. */
export function inPartnerScope(
  scope: PartnerScope,
  artifact: Pick<ArtifactRec, 'fromPartnerId' | 'toPartnerId'>,
): boolean {
  if (scope === undefined) return true;
  const { fromPartnerId: from, toPartnerId: to } = artifact;
  return (from !== null && scope.includes(from)) || (to !== null && scope.includes(to));
}

/** The answer of a scoped principal for an action that names config outside its scope. */
export const SCOPED_ACTION_MESSAGE = 'A partner-scoped member cannot run this action';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * A stand-in for an out-of-scope artifact id in a bulk action, under a secret `key`. The action
 * must treat the stand-in exactly as it treats an id the tenant does not have, so it is:
 * - unguessable: an HMAC of the lower-cased id under a key drawn at random for each action call,
 *   so a request can never list an id beside its own stand-in;
 * - never an artifact's id: a UUIDv8 (version nibble 8, RFC variant), while artifacts get UUIDv7
 *   or UUIDv5 ids, and it passes every check a real UUID passes;
 * - spelled like the id: a letter wherever the id has a letter, in the same case. So two ids
 *   give equal stand-ins exactly when they are equal, and stand-ins equal after lower-casing
 *   exactly when the ids are. An action that compares ids as written (discard) and one that
 *   lower-cases them (the run functions) then group the stand-ins as they would group the ids.
 * `id` must be a UUID (8-4-4-4-12 hex digits, any case). It is an artifact's id in some
 * spelling, so its version (index 14) is a digit, the one place the stand-in does not copy.
 */
export function standInId(id: string, key: Uint8Array): string {
  const lower = id.toLowerCase();
  const bytes = createHmac('sha512', key).update(`spur:scope-stand-in:${lower}`).digest();
  return [...id]
    .map((c, i) => {
      const at = lower.charAt(i);
      const b = bytes[i] as number;
      const out = standInChar(at, i, b);
      return c === at ? out : out.toUpperCase();
    })
    .join('');
}

/** The stand-in's character at index `i`, for the id's lower-case character `at`. */
function standInChar(at: string, i: number, b: number): string {
  const letter = at >= 'a' && at <= 'f';
  if (at === '-') return '-';
  // The version: 8, a digit like every UUID version.
  if (i === 14) return '8';
  // The RFC variant (8, 9, a or b); a letter where the id has one.
  if (i === 19) return (letter ? 'ab' : '89').charAt(b & 1);
  return letter ? HEX_LETTERS.charAt(b % 6) : HEX.charAt(b % 16);
}
const HEX = '0123456789abcdef';
const HEX_LETTERS = 'abcdef';

/**
 * Every member of `T`, each written out: a wrapper typed with it fails to compile when the
 * interface gains a member it does not list, so a new source method is never passed through
 * unscoped by accident (fail closed). Wrappers build it without spreading the inner source.
 */
// The Record half makes every member required, an optional one included (its value may be
// undefined); the interface half keeps each member's type.
export type Exhaustive<T> = T & Record<keyof T, unknown>;

/** The runs area with the scope applied (REQ-API-011 paths: list, detail, lineage, payload). */
export function scopeRunsSource(runs: RunsSource, scope: readonly string[]): RunsSource {
  const partnerIds = [...scope];
  const visible = (a: ArtifactRec | null) => (a !== null && inPartnerScope(scope, a) ? a : null);
  /** True when the artifact exists and is in scope; read through the same tracking path. */
  const allowed = async (id: string) =>
    visible((await runs.getArtifacts([id]))[0] ?? null) !== null;
  const scoped: Exhaustive<RunsSource> = {
    traceNodeCap: runs.traceNodeCap,
    // Runs name no artifact; WP-807 classifies `runs`, `run` and `Run.route` for scoped members.
    getRuns: (ids) => runs.getRuns(ids),
    listRuns: (filter, first, after) => runs.listRuns(filter, first, after),
    getArtifacts: async (ids) => (await runs.getArtifacts(ids)).map(visible),
    // A trace from an in-scope root never reaches an out-of-scope node, nor the nodes below it.
    childrenOf: async (ids) =>
      (await runs.childrenOf(ids)).map((list) => list.filter((a) => inPartnerScope(scope, a))),
    searchArtifacts: (filter, first, after) =>
      runs.searchArtifacts({ ...filter, partnerIds }, first, after),
    eventsOf: async (id) => ((await allowed(id)) ? runs.eventsOf(id) : []),
    tree: async (id) => ((await allowed(id)) ? runs.tree(id) : null),
    downloadUrl: async (id, ttl) => ((await allowed(id)) ? runs.downloadUrl(id, ttl) : null),
  };
  return scoped;
}

/** Dashboard counts of the scoped set only, counted by the search index. */
export function scopeStatsSource(stats: StatsSource, scope: readonly string[]): StatsSource {
  const partnerIds = [...scope];
  const scoped: Exhaustive<StatsSource> = {
    read: (args) => stats.read({ ...args, partnerIds }),
  };
  return scoped;
}

/**
 * The actions with the scope applied. Each id that names an artifact outside the scope is
 * replaced by its `standInId`, under a key drawn for that one call, before the action runs. So
 * the answer for it (user error, index, message, run) is exactly the answer for an unknown id,
 * and the action never touches it. Audits name the caller's ids that the action started or
 * discarded, so a stand-in, which nothing can start, never reaches one.
 * `runRoute`, `submitInbound` and a resend through a chosen channel name config a scoped member
 * cannot read (WP-807), so they are refused (Q-1036).
 */
export function scopeActionsSource(
  actions: ActionsSource,
  runs: RunsSource,
  scope: readonly string[],
): ActionsSource {
  /** The ids with every out-of-scope artifact id replaced; other ids are passed unchanged. */
  async function inScopeIds(ids: readonly string[]): Promise<string[]> {
    // Stored ids are lower case and the run functions lower-case their input, so the check
    // reads the lower-case id too: a changed case cannot slip past the scope.
    const lookups = ids.map((id) => (UUID.test(id) ? id.toLowerCase() : null));
    const wanted = [...new Set(lookups.filter((id): id is string => id !== null))];
    const found = new Map<string, ArtifactRec | null>();
    const records = wanted.length === 0 ? [] : await runs.getArtifacts(wanted);
    wanted.forEach((id, i) => {
      found.set(id, records[i] ?? null);
    });
    const key = randomBytes(32);
    return ids.map((id, i) => {
      const a = found.get(lookups[i] ?? '') ?? null;
      return a !== null && !inPartnerScope(scope, a) ? standInId(id, key) : id;
    });
  }
  const refuse = (): never => {
    throw forbidden(SCOPED_ACTION_MESSAGE);
  };
  const scoped: Exhaustive<ActionsSource> = {
    runRoute: async () => refuse(),
    submitInbound: async () => refuse(),
    retryArtifacts: async (ids) => actions.retryArtifacts(await inScopeIds(ids)),
    reprocessArtifacts: async (ids) => actions.reprocessArtifacts(await inScopeIds(ids)),
    async resendArtifacts(ids, channelId) {
      if (channelId !== null) refuse();
      return actions.resendArtifacts(await inScopeIds(ids), null);
    },
    discardArtifacts: async (ids, reason) =>
      actions.discardArtifacts(await inScopeIds(ids), reason),
  };
  return scoped;
}

/**
 * The request's sources with the principal's partner scope applied (REQ-SEC-015). An unscoped
 * principal gets the sources unchanged, so it sees exactly what it saw before (WP-806 AC5).
 */
export function scopeSources(
  sources: Sources,
  principal: Pick<Principal, 'partnerScope'>,
): Sources {
  const scope = principal.partnerScope;
  if (scope === undefined) return sources;
  const scoped: Exhaustive<Sources> = {
    // The areas that read or act on artifacts.
    runs: scopeRunsSource(sources.runs, scope),
    stats: scopeStatsSource(sources.stats, scope),
    actions: scopeActionsSource(sources.actions, sources.runs, scope),
    // No artifacts here: the caller's own identity, and staged uploads of its tenant.
    identity: sources.identity,
    uploads: sources.uploads,
    // Config, counters and admin data: WP-807 filters partners to the scope and refuses the rest.
    partners: sources.partners,
    channels: sources.channels,
    routes: sources.routes,
    rules: sources.rules,
    grammars: sources.grammars,
    mappings: sources.mappings,
    mappingTests: sources.mappingTests,
    codeLists: sources.codeLists,
    counters: sources.counters,
    admin: sources.admin,
    invitations: sources.invitations,
    bundles: sources.bundles,
    alerts: sources.alerts,
    webhooks: sources.webhooks,
  };
  return scoped;
}
