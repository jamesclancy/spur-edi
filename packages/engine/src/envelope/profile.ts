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
import type { EnvelopeStandard } from './numbers.ts';

/** Settings of the EDI editypes, the only ones with an override hook. */
export type EdiSettings = Exclude<CompleteEnvelopeSettings, { editype: 'idoc' | 'tradacoms' }>;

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
): EdiSettings;
export function envelopeSettings(
  config: Pick<CompiledConfig, 'envelopeProfiles'>,
  leg: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EnvelopeStandard,
  toPartnerId: string,
): CompleteEnvelopeSettings;
export function envelopeSettings(
  config: Pick<CompiledConfig, 'envelopeProfiles'>,
  leg: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EnvelopeStandard,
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

/** The layers of `envelopeSettings`, lowest first; at least one is set. */
function envelopeLayers(
  { envelopeProfiles }: Pick<CompiledConfig, 'envelopeProfiles'>,
  { envelopeProfileId }: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EnvelopeStandard,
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
 *
 * WP-714: a value is never written into a part of the settings the profile does not have. The UNG
 * addresses apply only when the EDIFACT profile has `groups`; otherwise each is left out and
 * `ignored` is told its address, so that an override never switches UNG/UNE wrapping on.
 */
export function overriddenSettings(
  settings: EdiSettings,
  values: Readonly<Record<string, string>>,
  refuse: OverrideRefusal,
  ignored: (address: string) => void = () => {},
): EdiSettings {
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
    if (!setPath(changed, path, value)) {
      ignored(address);
      continue;
    }
    paths.push([address, path]);
  }
  if (paths.length === 0) return settings;
  const parsed = completeEnvelopeSettingsSchema.safeParse(changed);
  // The editype was copied from `settings`, so the result is of the same variant.
  if (parsed.success) return parsed.data as EdiSettings;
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

/**
 * Writes `value` at `path` and returns true, or returns false and writes nothing when an object on
 * the way is missing: an override never adds a part, such as `groups`, the profile does not have.
 */
function setPath(target: Record<string, unknown>, path: readonly string[], value: string): boolean {
  let node = target;
  for (const key of path.slice(0, -1)) {
    const next = node[key];
    if (typeof next !== 'object' || next === null) return false;
    node = next as Record<string, unknown>;
  }
  node[path.at(-1) as string] = value;
  return true;
}

/** One path starts with the other. */
const related = (a: readonly string[], b: readonly string[]): boolean =>
  a.slice(0, b.length).every((key, i) => key === b[i]) ||
  b.slice(0, a.length).every((key, i) => key === a[i]);

const invalid = (message: string, details: Record<string, unknown>): SpurError =>
  new SpurError('CONFIG_INVALID', message, { details });
