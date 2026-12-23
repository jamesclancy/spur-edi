import {
  type CompleteEnvelopeSettings,
  completeEnvelopeSettingsSchema,
  resolveEnvelopeSettings,
  SpurError,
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
  { envelopeProfiles }: Pick<CompiledConfig, 'envelopeProfiles'>,
  { envelopeProfileId }: Pick<CompiledOutboundLeg, 'envelopeProfileId'>,
  editype: EdiEditype,
  toPartnerId: string,
): CompleteEnvelopeSettings {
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

const invalid = (message: string, details: Record<string, unknown>): SpurError =>
  new SpurError('CONFIG_INVALID', message, { details });
