import {
  type CompleteEnvelopeSettings,
  completeEnvelopeSettingsSchema,
  EDIFACT_OVERRIDABLE_ADDRESSES,
  resolveEnvelopeSettings,
  SpurError,
  X12_OVERRIDABLE_ADDRESSES,
} from '@spur/domain';
import type { CompiledConfig, CompiledEnvelopeProfile, CompiledOutboundLeg } from '@spur/ports';
import type { EdiEditype } from '../parse/plan.ts';

/**
 * The complete envelope settings for a receiver (REQ-ENV-005), or CONFIG_INVALID.
 *
 * SPEC-Q-274: point 1. Every stored profile has an editype, so the layers are, lowest first: the
 * editype's oldest profile without a partner, the profile the leg names, the receiver's own.
 */
export function envelopeSettings(
  config: Pick<CompiledConfig, 'envelopeProfiles'>,
  leg: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EdiEditype,
  toPartnerId: string,
): CompleteEnvelopeSettings {
  const layers = envelopeLayers(config, leg, editype, toPartnerId);
  const [tenant, forEditype, partner] = layers.map((layer) => layer?.settings);
  const parsed = completeEnvelopeSettingsSchema.safeParse(
    resolveEnvelopeSettings(tenant, forEditype, partner),
  );
  if (parsed.success) return parsed.data;
  throw invalid('The envelope profile is incomplete or invalid', {
    editype,
    toPartnerId,
    profileIds: layers.flatMap((layer) => layer?.id ?? []),
    issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), code: i.code })),
  });
}

/** The highest profile layer that names the resolved `overrideHook` (CR-030 decision 4). */
export function overrideHookProfileId(
  config: Pick<CompiledConfig, 'envelopeProfiles'>,
  leg: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EdiEditype,
  toPartnerId: string,
): string | undefined {
  const layers = envelopeLayers(config, leg, editype, toPartnerId);
  return layers.findLast((layer) => layer?.settings.overrideHook !== undefined)?.id;
}

/** The layers of `envelopeSettings`, lowest first; at least one is set. */
function envelopeLayers(
  { envelopeProfiles }: Pick<CompiledConfig, 'envelopeProfiles'>,
  { envelopeProfileId }: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EdiEditype,
  toPartnerId: string,
): (CompiledEnvelopeProfile | undefined)[] {
  const profiles = envelopeProfiles
    .filter((p) => p.editype === editype)
    .sort((a, b) => (a.id < b.id ? -1 : 1));
  const named = profiles.find((p) => p.id === envelopeProfileId);
  const ofOther = named?.partnerId !== undefined && named.partnerId !== toPartnerId;
  if (envelopeProfileId !== undefined && (named === undefined || ofOther)) {
    throw invalid('The envelope profile of the outbound leg does not fit the document', {
      envelopeProfileId,
      editype,
      toPartnerId,
    });
  }
  const own = named?.partnerId === undefined ? undefined : named;
  const layers: (CompiledEnvelopeProfile | undefined)[] = [
    profiles.find((p) => p.partnerId === undefined),
    own === undefined ? named : undefined,
    own ?? profiles.find((p) => p.partnerId === toPartnerId),
  ];
  if (layers.every((layer) => layer === undefined)) {
    throw invalid('No envelope profile for the document', { editype, toPartnerId });
  }
  return layers;
}

/** Why an override was refused, and which address caused it. */
export type OverrideRefusal = (
  address: string,
  message: string,
  details?: Record<string, unknown>,
) => Error;

/**
 * The settings with the override hook's values written in (CR-030 decision 2, SPEC-Q-387). Each
 * address must be one the resolved profile lists; its value replaces the settings field the address
 * maps to, and the result must pass the complete settings schema. Control numbers, counts, dates,
 * times and the test indicator are not settings fields, so no address reaches them. `refuse` makes
 * the error for an address that is not listed or a value the schema refuses.
 */
export function overriddenSettings(
  settings: CompleteEnvelopeSettings,
  values: Readonly<Record<string, string>>,
  refuse: OverrideRefusal,
): CompleteEnvelopeSettings {
  const entries = Object.entries(values);
  if (entries.length === 0) return settings;
  const fields =
    settings.editype === 'x12' ? X12_OVERRIDABLE_ADDRESSES : EDIFACT_OVERRIDABLE_ADDRESSES;
  const listed = settings.overridableFields ?? [];
  const changed: Record<string, unknown> = structuredClone(settings);
  const paths: [address: string, path: string[]][] = [];
  for (const [address, value] of entries) {
    const field = Object.hasOwn(fields, address) ? fields[address] : undefined;
    if (field === undefined || !listed.includes(address)) {
      throw refuse(
        address,
        `The envelope override hook set ${address}, which the envelope profile does not list`,
      );
    }
    const path = field.split('.');
    setPath(changed, path, value);
    paths.push([address, path]);
  }
  const parsed = completeEnvelopeSettingsSchema.safeParse(changed);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((i) => i.path.map(String));
  const [first] = paths;
  const blamed = paths.find(([, path]) => issues.some((issue) => related(issue, path))) ?? first;
  const address = blamed?.[0] ?? '';
  throw refuse(
    address,
    `The envelope override hook set ${address} to a value the envelope settings do not accept`,
    { issues: issues.map((issue) => issue.join('.')) },
  );
}

/** Writes `value` at `path`, creating the objects on the way. */
function setPath(target: Record<string, unknown>, path: readonly string[], value: string): void {
  let node = target;
  for (const key of path.slice(0, -1)) {
    const next = node[key];
    const child: Record<string, unknown> =
      typeof next === 'object' && next !== null ? (next as Record<string, unknown>) : {};
    node[key] = child;
    node = child;
  }
  node[path.at(-1) as string] = value;
}

/** One path starts with the other. */
const related = (a: readonly string[], b: readonly string[]): boolean =>
  a.slice(0, b.length).every((key, i) => key === b[i]) ||
  b.slice(0, a.length).every((key, i) => key === a[i]);

const invalid = (message: string, details: Record<string, unknown>): SpurError =>
  new SpurError('CONFIG_INVALID', message, { details });
