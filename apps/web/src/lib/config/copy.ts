import type { JsonSchema } from '@spur/ui';
import type { ChannelFormSchema } from '../form-schemas';
import type { RouteShape } from '../routing-forms';

// Clone (WP-827, REQ-WEB-012, Q-968): pure copies of a partner, channel or route for the create
// form. Codes, names, identifiers, hosts, users and paths are cleared for the user to enter;
// secrets are never copied (REQ-CH-004). WP-828's guided flow reuses these functions.

/**
 * Channel settings the clone clears, at any depth: where the partner's endpoint is (host),
 * who we sign in as (user) and where files go (paths). The generated settings schemas carry no
 * marker for these, so they are named here, by the property names the channel types use.
 * Host keys and certificate fingerprints pin the old host, so they go with it.
 */
// SPEC-Q-1086
export const CLONE_CLEARED_SETTINGS: ReadonlySet<string> = new Set([
  // host
  'host',
  'url',
  'endpoint',
  'authUrl',
  'hostKeys',
  'certificateFingerprints',
  // user
  'user',
  'username',
  // paths
  'inboundPath',
  'outboundPath',
  'moveTo',
  'folder',
  'prefix',
  'keyPrefix',
  'inboxPrefix',
  'mailbox',
]);

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The schema itself and every union option, flattened. */
function variants(schema: JsonSchema): JsonSchema[] {
  const options = [...(schema.oneOf ?? []), ...(schema.anyOf ?? [])];
  return [schema, ...options.flatMap(variants)];
}

/**
 * `value` without any part the schema marks `writeOnly` (REQ-CH-004). A union counts as
 * write-only where any option does, so a secret in one branch is dropped whichever branch the
 * value matches. Returns `undefined` when the whole value is write-only.
 */
export function withoutWriteOnly(schema: JsonSchema | undefined, value: unknown): unknown {
  if (schema === undefined) return value;
  const all = variants(schema);
  if (all.some((s) => s.writeOnly === true)) return undefined;
  if (Array.isArray(value)) {
    const items = all.flatMap((s) => (s.items ? [s.items] : []));
    return value
      .map((v) => items.reduce<unknown>((acc, item) => withoutWriteOnly(item, acc), v))
      .filter((v) => v !== undefined);
  }
  if (!isObject(value)) return value;
  const out: Json = {};
  for (const [key, child] of Object.entries(value)) {
    const subs = all.flatMap((s) => {
      const prop = s.properties?.[key];
      if (prop) return [prop];
      return typeof s.additionalProperties === 'object' ? [s.additionalProperties] : [];
    });
    const kept = subs.reduce<unknown>((acc, sub) => withoutWriteOnly(sub, acc), child);
    if (kept !== undefined) out[key] = kept;
  }
  return out;
}

/** `value` without any property named in `names`, at any depth. */
function withoutNames(value: unknown, names: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) return value.map((v) => withoutNames(v, names));
  if (!isObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !names.has(key))
      .map(([key, child]) => [key, withoutNames(child, names)]),
  );
}

const deepCopy = <T>(value: T): T => structuredClone(value);

/** A stored channel as the clone reads it; `hasSecret` and the like are ignored. */
export interface ChannelSource {
  type: string;
  direction: 'IN' | 'OUT';
  active: boolean;
  archive: boolean;
  settings: unknown;
  scheduleCron: string | null;
  timezone: string | null;
  filenameTemplate: string | null;
}

/** A channel for the create form: a `ChannelInput` without an id, code and name empty. */
export interface ChannelCopy extends ChannelSource {
  code: '';
  name: '';
  settings: Json;
}

/**
 * A channel's copy (AC1). Settings lose every write-only field of the type's settings schema,
 * every property named like one of the type's secret fields (they belong in `setChannelSecret`,
 * never in settings) and the host, user and paths. The stored secret is never read: the API
 * returns only `hasSecret`, which the copy leaves out, so the clone starts with no secret.
 */
export function copyChannel(
  channel: ChannelSource,
  form: Pick<ChannelFormSchema, 'settings' | 'secretFields'> | undefined,
): ChannelCopy {
  const secrets = new Set(form?.secretFields.map((f) => f.name));
  const visible = withoutWriteOnly(form?.settings, channel.settings);
  const settings = withoutNames(withoutNames(visible, secrets), CLONE_CLEARED_SETTINGS);
  return {
    code: '',
    name: '',
    type: channel.type,
    direction: channel.direction,
    active: channel.active,
    archive: channel.archive,
    settings: isObject(settings) ? deepCopy(settings) : {},
    scheduleCron: channel.scheduleCron,
    timezone: channel.timezone,
    filenameTemplate: channel.filenameTemplate,
  };
}

/** A stored partner as the clone reads it. */
export interface PartnerSource {
  isSelf: boolean;
  active: boolean;
  ackSlaMinutes: number | null;
  attributes: unknown;
}

/** A partner for the create form: a `PartnerInput` without an id. */
export interface PartnerCopy {
  code: '';
  name: '';
  isSelf: false;
  active: boolean;
  ackSlaMinutes: number | null;
  attributes: unknown;
  identifiers: [];
}

/**
 * A partner's copy (AC2): code, name and identifiers cleared, and never the tenant's own
 * partner (`isSelf`), since a tenant has one. Attributes lose any write-only field of the
 * partner form schema. Groups and envelope profiles are not part of the create form.
 */
// SPEC-Q-1087
export function copyPartner(partner: PartnerSource, schema?: JsonSchema): PartnerCopy {
  const attributes =
    partner.attributes == null
      ? undefined
      : withoutWriteOnly(schema?.properties?.attributes, partner.attributes);
  return {
    code: '',
    name: '',
    isSelf: false,
    active: partner.active,
    ackSlaMinutes: partner.ackSlaMinutes,
    attributes: attributes === undefined ? undefined : deepCopy(attributes),
    identifiers: [],
  };
}

type Leg<T> = Omit<T, 'id'>;
/** A route for the create form: the stored route without ids, code and name empty. */
export type RouteCopy = Omit<RouteShape, 'code' | 'name'> & { code: ''; name: '' };

type Ref = { archivedAt?: string | null } | null | undefined;
type LegRefs = {
  channel: Ref;
  fixedFromPartner?: Ref;
  fixedToPartner?: Ref;
  toPartner?: Ref;
};
/** True when the leg names an archived channel or partner (WP-822, REQ-API-012). */
const onArchived = (leg: LegRefs) =>
  [leg.channel, leg.fixedFromPartner, leg.fixedToPartner, leg.toPartner].some(
    (ref) => ref?.archivedAt != null,
  );

/** How many of the route's legs name an archived channel or partner; the copy leaves them out. */
export function archivedLegCount(route: Pick<RouteShape, 'inbound' | 'outbound'>): number {
  return [...route.inbound, ...route.outbound].filter(onArchived).length;
}

/**
 * A route's copy (AC3): code and name cleared; every leg keeps its channel, partners, group,
 * envelope profile and merge policy, for the user to change in the form. Leg ids are dropped,
 * so saving creates new legs and never moves the source's. Legs on an archived channel or
 * partner are left out: a clone does not copy archived items.
 */
// SPEC-Q-1088
export function copyRoute(route: RouteShape): RouteCopy {
  const legs = <T extends LegRefs>(list: readonly T[]): Leg<T>[] =>
    list
      .filter((leg) => !onArchived(leg))
      .map((leg) => {
        const { id: _, ...rest } = leg as T & { id?: unknown };
        return deepCopy(rest) as Leg<T>;
      });
  return {
    code: '',
    name: '',
    mode: route.mode,
    active: route.active,
    // A copy is a new, unarchived route (CR-087).
    archivedAt: null,
    settings: deepCopy(route.settings),
    inbound: legs(route.inbound),
    outbound: legs(route.outbound),
  };
}
