import { MAX_MERGE_BYTES, MAX_MERGE_DOCUMENTS } from '@spur/domain';
import type { JsonSchema } from '@spur/ui';
import type {
  ConfigRoutesQuery,
  Editype,
  RouteInput,
  RoutingOptionsQuery,
  RoutingPartnersQuery,
} from '../gql/graphql';
import { notArchived } from './archive';

// Route forms (WP-515, section 13 `RouteInput`) as JSON Schema for SchemaForm. The translation
// rule forms build on the same choices. Channels, partners, groups, profiles and mappings are chosen by
// code; the form keys match the input fields so a `UserError.field` path lands on its field
// (REQ-API-004). Leg order in the form is the leg `seq`.

export type RouteRow = ConfigRoutesQuery['routes'][number];
/** A route's fields and legs without ids: a stored route or its clone (WP-827). */
export type RouteShape = Omit<RouteRow, 'id' | 'inbound' | 'outbound'> & {
  inbound: Omit<RouteRow['inbound'][number], 'id'>[];
  outbound: Omit<RouteRow['outbound'][number], 'id'>[];
};
/** A partner as the `RoutingPartners` query reads it, with its groups and envelope profiles. */
export type RoutingPartner = RoutingPartnersQuery['partners']['edges'][number]['node'];

export interface Choice {
  id: string;
  label: string;
}

/** The choices the route and rule forms offer, each an id with a unique label. */
export interface RoutingChoices {
  inChannels: (Choice & { scheduleCron: string | null; timezone: string | null })[];
  outChannels: Choice[];
  partners: Choice[];
  groups: Choice[];
  envelopeProfiles: Choice[];
  mappings: Choice[];
  mappingVersions: Choice[];
}

export const EDITYPES: readonly Editype[] = [
  'EDIFACT',
  'X12',
  'XML',
  'JSON',
  'CSV',
  'FIXED',
  'RAW',
  'IDOC',
  'TRADACOMS',
  'XLSX',
  'TEMPLATE',
];

/** Editypes an inbound leg may name: `template` is write only (CR-043, Q-744). */
export const INBOUND_EDITYPES: readonly Editype[] = EDITYPES.filter((e) => e !== 'TEMPLATE');

/** Display labels of the v1.1 editypes in pickers and lists (WP-701); the v1 ones show their value. */
export const EDITYPE_LABELS: Readonly<Partial<Record<Editype, string>>> = {
  IDOC: 'IDoc',
  TRADACOMS: 'TRADACOMS',
  XLSX: 'Excel',
  TEMPLATE: 'Template',
};

/** The label of an editype given upper case (GraphQL) or lower case (domain); else the value as given. */
export const editypeLabel = (editype: string): string =>
  EDITYPE_LABELS[editype.toUpperCase() as Editype] ?? editype;

/**
 * The `RoutingOptions` result and every page of `RoutingPartners` as form choices; groups come
 * from their members.
 */
export function routingChoices(
  data: RoutingOptionsQuery,
  partners: readonly RoutingPartner[],
): RoutingChoices {
  const groups = new Map<string, Choice>();
  for (const p of partners) {
    // REQ-API-012: pickers never offer archived items. The lists leave them out already, but a
    // partner's `groups` names archived groups too.
    for (const g of notArchived(p.groups)) groups.set(g.id, { id: g.id, label: g.code });
  }
  const byCode = (a: Choice, b: Choice) => a.label.localeCompare(b.label);
  return {
    inChannels: data.channels
      .filter((c) => c.direction === 'IN')
      .map((c) => ({
        id: c.id,
        label: c.code,
        scheduleCron: c.scheduleCron ?? null,
        timezone: c.timezone ?? null,
      })),
    outChannels: data.channels
      .filter((c) => c.direction === 'OUT')
      .map((c) => ({ id: c.id, label: c.code })),
    partners: partners.map((p) => ({ id: p.id, label: p.code })),
    groups: [...groups.values()].sort(byCode),
    envelopeProfiles: partners.flatMap((p) =>
      p.envelopeProfiles.map((e) => ({ id: e.id, label: `${p.code} ${e.editype}` })),
    ),
    mappings: data.mappings.map((m) => ({ id: m.id, label: m.code })),
    mappingVersions: data.mappings.flatMap((m) =>
      m.versions.map((v) => ({ id: v.id, label: `${m.code} v${v.version}` })),
    ),
  };
}

export const text = (title: string, extra: Partial<JsonSchema> = {}): JsonSchema => ({
  type: 'string',
  minLength: 1,
  title,
  ...extra,
});
export const pick = (title: string, choices: Choice[], description?: string): JsonSchema => ({
  enum: choices.map((c) => c.label),
  title,
  description,
});
export const editype = (
  description?: string,
  editypes: readonly Editype[] = EDITYPES,
): JsonSchema => ({
  enum: [...editypes],
  title: 'Editype',
  description,
});

/**
 * The optional caps of a merge batch (CR-040). The form shows them so that saving a leg keeps a
 * stored cap: a key the form does not render would be dropped (WP-306e follow-up, WP-535).
 */
const MERGE_CAPS: Record<string, JsonSchema> = {
  maxDocuments: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_MERGE_DOCUMENTS,
    title: 'Max documents',
    description: `Most documents in one merged file; not set means ${MAX_MERGE_DOCUMENTS}.`,
  },
  maxBytes: {
    type: 'integer',
    minimum: 1,
    maximum: MAX_MERGE_BYTES,
    title: 'Max bytes',
    description: `Most bytes in one merged file; not set means ${MAX_MERGE_BYTES}.`,
  },
};

const MERGE_POLICY: JsonSchema = {
  title: 'Merge policy',
  description: 'How documents for the same partner are merged into one outbound file.',
  oneOf: [
    { type: 'object', properties: { kind: { const: 'none' } }, required: ['kind'] },
    {
      type: 'object',
      properties: { kind: { const: 'per-run' }, ...MERGE_CAPS },
      required: ['kind'],
    },
    {
      type: 'object',
      properties: {
        kind: { const: 'window' },
        windowSeconds: { type: 'integer', minimum: 1, maximum: 86_400, title: 'Window seconds' },
        ...MERGE_CAPS,
      },
      required: ['kind', 'windowSeconds'],
    },
  ],
};

/** Section 13 `RouteInput` with ordered inbound and outbound legs. */
export function routeFormSchema(c: RoutingChoices): JsonSchema {
  return {
    type: 'object',
    properties: {
      code: text('Code', { maxLength: 64 }),
      name: text('Name', { maxLength: 200 }),
      mode: { enum: ['TRANSLATE', 'PASSTHROUGH'], default: 'TRANSLATE', title: 'Mode' },
      active: { type: 'boolean', default: true, title: 'Active' },
      inbound: {
        type: 'array',
        title: 'Inbound legs',
        description: 'Tried in order; the schedule comes from the inbound channel.',
        items: {
          type: 'object',
          properties: {
            channelId: pick('Channel', c.inChannels),
            editype: editype('Not set means auto-detect.', INBOUND_EDITYPES),
            messageType: text('Message type'),
            fixedFromPartnerId: pick('Fixed from partner', c.partners),
            fixedToPartnerId: pick('Fixed to partner', c.partners),
            unknownPartnerPolicy: {
              enum: ['ERROR', 'ACCEPT'],
              default: 'ERROR',
              title: 'Unknown partner policy',
            },
          },
          required: ['channelId', 'unknownPartnerPolicy'],
        },
      },
      outbound: {
        type: 'array',
        title: 'Outbound legs',
        items: {
          type: 'object',
          properties: {
            channelId: pick('Channel', c.outChannels),
            editype: editype(),
            messageType: text('Message type'),
            toPartnerId: pick('To partner', c.partners),
            toGroupId: pick('To group', c.groups),
            testIndicator: { type: 'boolean', title: 'Test indicator' },
            envelopeProfileId: pick('Envelope profile', c.envelopeProfiles),
            mergePolicy: MERGE_POLICY,
          },
          required: ['channelId', 'mergePolicy'],
        },
      },
      settings: {
        type: 'object',
        title: 'Settings',
        description: 'Route settings as JSON.',
      },
    },
    required: ['code', 'name', 'mode', 'inbound', 'outbound'],
  };
}

export const labelOf = (choices: Choice[], id: string | null | undefined) =>
  id ? choices.find((c) => c.id === id)?.label : undefined;
export const idOf = (choices: Choice[], label: unknown) =>
  typeof label === 'string' ? (choices.find((c) => c.label === label)?.id ?? null) : null;
export const defined = (o: Record<string, unknown>) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== null));

/** The label for a stored reference the choices do not list. */
export const unlistedLabel = (id: string) => `Unlisted (id ${id})`;

/**
 * The choices plus every item the route already refers to that they do not list, such as a
 * tenant-default envelope profile, a group with no listed member or a partner past the first
 * page. Each shows as "Unlisted (id …)", so saving the route keeps the reference.
 */
export function withRouteReferences(c: RoutingChoices, r: RouteShape): RoutingChoices {
  const add = <T extends Choice>(
    list: T[],
    ids: (string | undefined)[],
    extra: Omit<T, keyof Choice>,
  ) => {
    const out = [...list];
    for (const id of ids) {
      if (id && !out.some((x) => x.id === id))
        out.push({ ...extra, id, label: unlistedLabel(id) } as T);
    }
    return out;
  };
  const partnerIds = [
    ...r.inbound.flatMap((l) => [l.fixedFromPartner?.id, l.fixedToPartner?.id]),
    ...r.outbound.map((l) => l.toPartner?.id),
  ];
  return {
    ...c,
    inChannels: add(
      c.inChannels,
      r.inbound.map((l) => l.channel.id),
      {
        scheduleCron: null,
        timezone: null,
      },
    ),
    outChannels: add(
      c.outChannels,
      r.outbound.map((l) => l.channel.id),
      {},
    ),
    partners: add(c.partners, partnerIds, {}),
    groups: add(
      c.groups,
      r.outbound.map((l) => l.toGroup?.id),
      {},
    ),
    envelopeProfiles: add(
      c.envelopeProfiles,
      r.outbound.map((l) => l.envelopeProfile?.id),
      {},
    ),
  };
}

/** A stored route as values for `routeFormSchema`. */
export function routeFormValues(r: RouteShape, c: RoutingChoices): Record<string, unknown> {
  const byId = <T extends { seq: number }>(legs: readonly T[]) =>
    [...legs].sort((a, b) => a.seq - b.seq);
  return defined({
    code: r.code,
    name: r.name,
    mode: r.mode,
    active: r.active,
    settings: r.settings,
    inbound: byId(r.inbound).map((l) =>
      defined({
        channelId: labelOf(c.inChannels, l.channel.id),
        editype: l.editype,
        messageType: l.messageType,
        fixedFromPartnerId: labelOf(c.partners, l.fixedFromPartner?.id),
        fixedToPartnerId: labelOf(c.partners, l.fixedToPartner?.id),
        unknownPartnerPolicy: l.unknownPartnerPolicy,
      }),
    ),
    outbound: byId(r.outbound).map((l) =>
      defined({
        channelId: labelOf(c.outChannels, l.channel.id),
        editype: l.editype,
        messageType: l.messageType,
        toPartnerId: labelOf(c.partners, l.toPartner?.id),
        toGroupId: labelOf(c.groups, l.toGroup?.id),
        testIndicator: l.testIndicator,
        envelopeProfileId: labelOf(c.envelopeProfiles, l.envelopeProfile?.id),
        mergePolicy: l.mergePolicy,
      }),
    ),
  });
}

export type Values = Record<string, unknown>;
const rows = (v: unknown): Values[] => (Array.isArray(v) ? (v as Values[]) : []);
export const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);

/** Form values as a `RouteInput`; codes become ids and each leg's position its `seq`. */
export function routeInput(values: Values, c: RoutingChoices, id?: string): RouteInput {
  return {
    id,
    code: String(values.code ?? ''),
    name: String(values.name ?? ''),
    mode: values.mode === 'PASSTHROUGH' ? 'PASSTHROUGH' : 'TRANSLATE',
    active: values.active !== false,
    settings: values.settings ?? {},
    inbound: rows(values.inbound).map((l, seq) => ({
      channelId: idOf(c.inChannels, l.channelId) ?? '',
      editype: (str(l.editype) as Editype | null) ?? null,
      messageType: str(l.messageType),
      fixedFromPartnerId: idOf(c.partners, l.fixedFromPartnerId),
      fixedToPartnerId: idOf(c.partners, l.fixedToPartnerId),
      unknownPartnerPolicy: l.unknownPartnerPolicy === 'ACCEPT' ? 'ACCEPT' : 'ERROR',
      seq,
    })),
    outbound: rows(values.outbound).map((l, seq) => ({
      channelId: idOf(c.outChannels, l.channelId) ?? '',
      editype: (str(l.editype) as Editype | null) ?? null,
      messageType: str(l.messageType),
      toPartnerId: idOf(c.partners, l.toPartnerId),
      toGroupId: idOf(c.groups, l.toGroupId),
      testIndicator: typeof l.testIndicator === 'boolean' ? l.testIndicator : null,
      envelopeProfileId: idOf(c.envelopeProfiles, l.envelopeProfileId),
      mergePolicy: l.mergePolicy ?? { kind: 'none' },
      seq,
    })),
  };
}

/** A merge policy as one line: `none`, `per-run` or `window 300 s`. */
export function mergePolicyText(policy: unknown): string {
  const p = policy as {
    kind?: unknown;
    windowSeconds?: unknown;
    maxDocuments?: unknown;
    maxBytes?: unknown;
  } | null;
  const kind =
    p?.kind === 'window'
      ? `window ${String(p.windowSeconds)} s`
      : typeof p?.kind === 'string'
        ? p.kind
        : '';
  const caps = [
    typeof p?.maxDocuments === 'number' ? count(p.maxDocuments, 'document', 'documents') : null,
    typeof p?.maxBytes === 'number' ? bytesText(p.maxBytes) : null,
  ].filter((c) => c !== null);
  return caps.length > 0 ? `${kind}, up to ${caps.join(' or ')}` : kind;
}

const count = (n: number, one: string, many: string): string =>
  `${n.toLocaleString('en')} ${n === 1 ? one : many}`;

/**
 * A merge cap in bytes, exact: MB and KB are binary, as in CR-040's "40 MB" default
 * (`MAX_MERGE_BYTES`), and a value that is not a whole number of either stays in bytes.
 */
function bytesText(n: number): string {
  const KB = 1024;
  const MB = KB * KB;
  if (n >= MB && n % MB === 0) return `${(n / MB).toLocaleString('en')} MB`;
  if (n >= KB && n % KB === 0) return `${(n / KB).toLocaleString('en')} KB`;
  return count(n, 'byte', 'bytes');
}

/** The schedule of a route's inbound channels: cron and time zone, or event-driven. */
export function routeSchedule(r: RouteRow): string {
  const legs = [...r.inbound].sort((a, b) => a.seq - b.seq);
  return legs
    .map((l) =>
      l.channel.scheduleCron
        ? `${l.channel.code}: ${l.channel.scheduleCron} (${l.channel.timezone ?? 'UTC'})`
        : `${l.channel.code}: on arrival`,
    )
    .join('; ');
}
