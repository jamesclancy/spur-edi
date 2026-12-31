import type { JsonSchema } from '@spur/ui';
import type {
  ChannelInput,
  ConfigChannelsQuery,
  ConfigPartnerQuery,
  ConfigTranslationRulesQuery,
  EnvelopeProfileInput,
  PartnerInput,
  ResolveTranslationInput,
  RouteInput,
  TranslationRuleInput,
} from '../../gql/graphql';
import type { ChannelFormSchema } from '../form-schemas';
import type { RouteRow } from '../routing-forms';
import {
  CLONE_CLEARED_SETTINGS,
  copyChannel,
  copyPartner,
  copyRoute,
  withoutWriteOnly,
} from './copy';

// "New partner from a model partner" (WP-828, REQ-WEB-012, Q-968): what the flow copies from the
// model, the steps it runs in a fixed order with the existing mutations, and each step's input.
// Pure: the step runner and the screen send the requests.

export type ModelPartner = NonNullable<ConfigPartnerQuery['partner']>;
export type ModelChannel = ConfigChannelsQuery['channels'][number];
export type ModelRule = ConfigTranslationRulesQuery['translationRules'][number];
type Profile = ModelPartner['envelopeProfiles'][number];

/** What the flow found from the model partner (deliverable 1). */
export interface Discovery {
  model: ModelPartner;
  /** The model's envelope profiles that are not archived. */
  profiles: Profile[];
  /** Routes with a leg that names the model; each is copied as a new route. */
  routes: RouteRow[];
  /** The channels of those routes' legs, each listed once. */
  channels: ModelChannel[];
  /** Rules that name the model as sender or receiver; copied with the new partner instead. */
  rules: ModelRule[];
  /** Rules that reach the model only through one of its groups: listed, not copied. */
  groupRules: ModelRule[];
}

const names = (id: string, ...refs: ({ id: string } | null | undefined)[]) =>
  refs.some((r) => r?.id === id);

/**
 * The model's profiles, routes, channels and rules. Archived items are never copied (WP-822).
 * SPEC-Q-1121: a route that names the model is copied whole, as a new route, with all its legs'
 * channels; rules that reach the model only through a group are not copied, since the new partner
 * is not a member of the group and a copy naming the same group would tie with the original.
 */
// SPEC-Q-1121
export function discover(
  model: ModelPartner,
  all: {
    routes: readonly RouteRow[];
    channels: readonly ModelChannel[];
    rules: readonly ModelRule[];
  },
): Discovery {
  const id = model.id;
  const routes = all.routes.filter(
    (r) =>
      r.archivedAt == null &&
      (r.inbound.some((l) => names(id, l.fixedFromPartner, l.fixedToPartner)) ||
        r.outbound.some((l) => names(id, l.toPartner))),
  );
  const used = new Set(
    routes.flatMap((r) => [...r.inbound, ...r.outbound].map((l) => l.channel.id)),
  );
  const groups = new Set(model.groups.map((g) => g.id));
  const live = all.rules.filter((r) => r.archivedAt == null);
  const direct = (r: ModelRule) => names(id, r.fromPartner, r.toPartner);
  const viaGroup = (r: ModelRule) =>
    [r.fromGroup?.id, r.toGroup?.id].some((g) => g !== undefined && groups.has(g));
  return {
    model,
    profiles: model.envelopeProfiles.filter((p) => p.archivedAt == null),
    routes,
    channels: all.channels.filter((c) => used.has(c.id) && c.archivedAt == null),
    rules: live.filter(direct),
    groupRules: live.filter((r) => !direct(r) && viaGroup(r)),
  };
}

/**
 * Envelope settings that name the receiving partner, by path: cleared for the user to enter.
 * The sender is the tenant, and qualifiers usually stay, so they are kept.
 */
// SPEC-Q-1121
export const PROFILE_CLEARED_PATHS: readonly string[] = [
  'receiverId',
  'applicationReceiverCode',
  'recipient.id',
  'groups.recipient.id',
  'receiver.partnerNumber',
  'receiver.code',
  'receiver.name',
];

/** A cleared setting the review asks for: a text, a number or a list of texts (one per line). */
export interface FieldInput {
  path: string;
  kind: 'text' | 'number' | 'list';
}

type Json = Record<string, unknown>;
const isObject = (v: unknown): v is Json =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function getPath(value: unknown, path: string): unknown {
  return path.split('.').reduce<unknown>((at, key) => (isObject(at) ? at[key] : undefined), value);
}

function setPath(target: Json, path: string, value: unknown): void {
  const keys = path.split('.');
  const last = keys.pop() as string;
  let at = target;
  for (const key of keys) {
    if (!isObject(at[key])) at[key] = {};
    at = at[key] as Json;
  }
  at[last] = value;
}

function deletePath(target: Json, path: string): void {
  const keys = path.split('.');
  const last = keys.pop() as string;
  const parent = getPath(target, keys.join('.'));
  if (keys.length === 0) delete target[last];
  else if (isObject(parent)) delete parent[last];
}

const kindOf = (v: unknown): FieldInput['kind'] =>
  Array.isArray(v) ? 'list' : typeof v === 'number' ? 'number' : 'text';

/** The profile's partner fields the model has set. */
export function profileFields(settings: unknown): FieldInput[] {
  return PROFILE_CLEARED_PATHS.filter((p) => getPath(settings, p) !== undefined).map((path) => ({
    path,
    kind: kindOf(getPath(settings, path)),
  }));
}

/**
 * The host, user and path settings (Q-1086) the model channel has set, at any depth outside
 * lists, without write-only fields and secret-named properties (REQ-CH-004).
 */
export function channelFields(channel: ModelChannel, form?: ChannelFormSchema): FieldInput[] {
  const secrets = new Set(form?.secretFields.map((f) => f.name));
  const visible = withoutWriteOnly(form?.settings, channel.settings);
  const out: FieldInput[] = [];
  const walk = (value: unknown, prefix: string) => {
    if (!isObject(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (secrets.has(key)) continue;
      const path = prefix ? `${prefix}.${key}` : key;
      if (CLONE_CLEARED_SETTINGS.has(key)) out.push({ path, kind: kindOf(child) });
      else walk(child, path);
    }
  };
  walk(visible, '');
  return out;
}

/** What the user enters on the review page (deliverable 2): ids and non-secret values only. */
export interface FlowInputs {
  partner: {
    code: string;
    name: string;
    identifiers: { standard: string; qualifier: string; value: string }[];
  };
  /** Per model profile id: cleared envelope settings by path. */
  profiles: Record<string, Record<string, string>>;
  /** Per model channel id: whether to copy it (or reuse it), code, name, cleared settings. */
  channels: Record<
    string,
    { copy: boolean; code: string; name: string; settings: Record<string, string> }
  >;
  /** Per model route id. */
  routes: Record<string, { code: string; name: string }>;
}

/** The review page's starting values: codes, names and identifier values empty. */
export function initialInputs(d: Discovery, forms: readonly ChannelFormSchema[]): FlowInputs {
  const fill = (fields: FieldInput[]) => Object.fromEntries(fields.map((f) => [f.path, '']));
  return {
    partner: {
      code: '',
      name: '',
      identifiers: d.model.identifiers.map((i) => ({ ...i, value: '' })),
    },
    profiles: Object.fromEntries(d.profiles.map((p) => [p.id, fill(profileFields(p.settings))])),
    channels: Object.fromEntries(
      d.channels.map((c) => [
        c.id,
        { copy: true, code: '', name: '', settings: fill(channelFields(c, formFor(forms, c))) },
      ]),
    ),
    routes: Object.fromEntries(d.routes.map((r) => [r.id, { code: '', name: '' }])),
  };
}

export const formFor = (
  forms: readonly ChannelFormSchema[],
  c: { type: string; direction: string },
) => forms.find((f) => f.type === c.type && f.direction === c.direction);

export type StepKind = 'partner' | 'identifiers' | 'profile' | 'channel' | 'route' | 'rule';

/** One step of the runner: one mutation. `source` is the model item it copies. */
export interface Step {
  key: string;
  kind: StepKind;
  source?: string;
  label: string;
}

const editype = (e: string) => e.toLowerCase();

/** The steps in the fixed order of deliverable 3: partner, identifiers, profiles, channels, routes, rules. */
export function planSteps(d: Discovery, inputs: FlowInputs): Step[] {
  const steps: Step[] = [{ key: 'partner', kind: 'partner', label: 'Create the partner' }];
  if (inputs.partner.identifiers.length > 0) {
    steps.push({ key: 'identifiers', kind: 'identifiers', label: 'Add its identifiers' });
  }
  for (const p of d.profiles) {
    steps.push({
      key: `profile:${p.id}`,
      kind: 'profile',
      source: p.id,
      label: `Create the ${editype(p.editype)} envelope profile`,
    });
  }
  for (const c of d.channels) {
    if (inputs.channels[c.id]?.copy === false) continue;
    steps.push({
      key: `channel:${c.id}`,
      kind: 'channel',
      source: c.id,
      label: `Create a channel like ${c.code}`,
    });
  }
  for (const r of d.routes) {
    steps.push({
      key: `route:${r.id}`,
      kind: 'route',
      source: r.id,
      label: `Create a route like ${r.code}`,
    });
  }
  for (const r of d.rules) {
    steps.push({
      key: `rule:${r.id}`,
      kind: 'rule',
      source: r.id,
      label: `Create a ${editype(r.fromEditype)} ${r.fromMessageType} translation rule`,
    });
  }
  return steps;
}

/** One step's mutation and input. */
export type StepRequest =
  | { kind: 'partner' | 'identifiers'; input: PartnerInput }
  | { kind: 'profile'; input: EnvelopeProfileInput }
  | { kind: 'channel'; input: ChannelInput }
  | { kind: 'route'; input: RouteInput }
  | { kind: 'rule'; input: TranslationRuleInput };

/** The forms the step inputs depend on (REQ-WEB-009). */
export interface FlowSchemas {
  partner: JsonSchema;
  channels: readonly ChannelFormSchema[];
}

/** Ids of the items made so far, by step key; `identifiers` holds the partner id. */
export type Created = Readonly<Record<string, string>>;

function typed(field: FieldInput | undefined, raw: string): unknown {
  if (field?.kind === 'number') return Number(raw);
  if (field?.kind === 'list') {
    return raw
      .split('\n')
      .map((s) => s.trim())
      .filter(Boolean);
  }
  return raw;
}

/** `settings` with the user's values at their paths; an empty value leaves the field out. */
function withValues(settings: Json, values: Record<string, string>, fields: FieldInput[]): Json {
  const out = structuredClone(settings);
  for (const field of fields) {
    const raw = values[field.path]?.trim() ?? '';
    if (raw === '') deletePath(out, field.path);
    else setPath(out, field.path, typed(field, raw));
  }
  return out;
}

const find = <T extends { id: string }>(list: readonly T[], id: string | undefined): T => {
  const item = list.find((x) => x.id === id);
  if (!item) throw new Error(`The model has no item ${id}`);
  return item;
};

/**
 * The step's request. Later steps point at the items earlier steps made: the new partner in place
 * of the model, copied channels and profiles in place of the model's.
 */
export function stepRequest(
  step: Step,
  d: Discovery,
  inputs: FlowInputs,
  created: Created,
  schemas: FlowSchemas,
): StepRequest {
  const partnerId = created.partner;
  const { code, name } = inputs.partner;
  const swapPartner = (ref: { id: string } | null | undefined) =>
    ref == null ? null : ref.id === d.model.id ? (partnerId ?? null) : ref.id;
  const swap = (prefix: string, id: string | null | undefined) =>
    id == null ? null : (created[`${prefix}:${id}`] ?? id);
  switch (step.kind) {
    case 'partner': {
      const {
        identifiers: _,
        code: __,
        name: ___,
        ...copy
      } = copyPartner(d.model, schemas.partner);
      return { kind: 'partner', input: { ...copy, code, name } };
    }
    case 'identifiers':
      return {
        kind: 'identifiers',
        input: { id: partnerId, code, name, identifiers: inputs.partner.identifiers },
      };
    case 'profile': {
      const p = find(d.profiles, step.source);
      const settings = isObject(p.settings) ? p.settings : {};
      const values = inputs.profiles[p.id] ?? {};
      return {
        kind: 'profile',
        input: {
          partnerId,
          editype: p.editype,
          settings: withValues(settings, values, profileFields(p.settings)),
        },
      };
    }
    case 'channel': {
      const c = find(d.channels, step.source);
      const form = formFor(schemas.channels, c);
      const own = inputs.channels[c.id] ?? { copy: true, code: '', name: '', settings: {} };
      const copy = copyChannel(c, form);
      return {
        kind: 'channel',
        input: {
          ...copy,
          code: own.code,
          name: own.name,
          settings: withValues(copy.settings, own.settings, channelFields(c, form)),
        },
      };
    }
    case 'route': {
      const r = find(d.routes, step.source);
      const copy = copyRoute(r);
      const own = inputs.routes[r.id] ?? { code: '', name: '' };
      return {
        kind: 'route',
        input: {
          code: own.code,
          name: own.name,
          mode: copy.mode,
          active: copy.active,
          settings: copy.settings ?? {},
          inbound: copy.inbound.map((l) => ({
            channelId: swap('channel', l.channel.id) as string,
            editype: l.editype,
            messageType: l.messageType,
            fixedFromPartnerId: swapPartner(l.fixedFromPartner),
            fixedToPartnerId: swapPartner(l.fixedToPartner),
            unknownPartnerPolicy: l.unknownPartnerPolicy,
            seq: l.seq,
          })),
          outbound: copy.outbound.map((l) => ({
            channelId: swap('channel', l.channel.id) as string,
            editype: l.editype,
            messageType: l.messageType,
            toPartnerId: swapPartner(l.toPartner),
            toGroupId: l.toGroup?.id ?? null,
            testIndicator: l.testIndicator,
            envelopeProfileId: swap('profile', l.envelopeProfile?.id),
            mergePolicy: l.mergePolicy,
            seq: l.seq,
          })),
        },
      };
    }
    case 'rule': {
      const r = find(d.rules, step.source);
      return {
        kind: 'rule',
        input: {
          fromEditype: r.fromEditype,
          fromMessageType: r.fromMessageType,
          alt: r.alt,
          fromPartnerId: swapPartner(r.fromPartner),
          fromGroupId: r.fromGroup?.id ?? null,
          toPartnerId: swapPartner(r.toPartner),
          toGroupId: r.toGroup?.id ?? null,
          mappingId: r.mapping.id,
          pinnedVersionId: r.pinnedVersion?.id ?? null,
          priority: r.priority,
          active: r.active,
        },
      };
    }
  }
}

/** A channel that needs a secret an Admin sets (deliverable 5, REQ-CH-004). */
export interface HandOff {
  id: string;
  code: string;
  fields: string[];
}

/** The created channels whose type has secret fields: the copy has none (REQ-CH-004). */
export function secretHandOff(
  d: Discovery,
  inputs: FlowInputs,
  created: Created,
  forms: readonly ChannelFormSchema[],
): HandOff[] {
  return d.channels.flatMap((c) => {
    const id = created[`channel:${c.id}`];
    const fields = formFor(forms, c)?.secretFields.map((f) => f.name) ?? [];
    if (id === undefined || fields.length === 0) return [];
    return [{ id, code: inputs.channels[c.id]?.code ?? c.code, fields }];
  });
}

/** One "which rule fires" check (deliverable 6): the copied rule should win for the new partner. */
export interface RuleCheck {
  ruleId: string;
  label: string;
  input: ResolveTranslationInput;
}

export function ruleChecks(d: Discovery, created: Created): RuleCheck[] {
  const partnerId = created.partner;
  if (partnerId === undefined) return [];
  return d.rules.flatMap((r) => {
    const ruleId = created[`rule:${r.id}`];
    if (ruleId === undefined) return [];
    const mine = (ref: { id: string } | null) => (ref?.id === d.model.id ? partnerId : null);
    return [
      {
        ruleId,
        label: `${editype(r.fromEditype)} ${r.fromMessageType}${r.alt ? ` (${r.alt})` : ''}`,
        input: {
          fromEditype: r.fromEditype,
          fromMessageType: r.fromMessageType,
          alt: r.alt,
          fromPartnerId: mine(r.fromPartner),
          toPartnerId: mine(r.toPartner),
        },
      },
    ];
  });
}
