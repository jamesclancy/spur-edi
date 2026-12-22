import { z } from 'zod';
import { SpurError } from '../errors.ts';
import { withoutSecretKeys } from './secrets.ts';

const char = z.string().length(1);
const isaCode = z.string().regex(/^[0-9A-Z]{2}$/, 'Two upper-case letters or digits');
const isaText = (max: number) => z.string().min(1).max(max);

/** X12 versions supported in v1 (REQ-ENV-001). */
export const X12_VERSIONS = ['00401', '00501'] as const;

/** REQ-ENV-001. ISA15 comes from the artifact's test flag and GS01 from the transaction set, so neither is stored. */
const x12Fields = {
  editype: z.literal('x12'),
  /** ISA01 */
  authorizationQualifier: isaCode,
  /** ISA02 */
  authorizationInformation: isaText(10),
  /** ISA03 */
  securityQualifier: isaCode,
  /** ISA04 */
  securityInformation: isaText(10),
  /** ISA05 */
  senderQualifier: isaCode,
  /** ISA06 */
  senderId: isaText(15),
  /** ISA07 */
  receiverQualifier: isaCode,
  /** ISA08 */
  receiverId: isaText(15),
  /** ISA11 for 00501 */
  repetitionSeparator: char,
  /** ISA12 */
  version: z.enum(X12_VERSIONS),
  /** ISA14 */
  acknowledgementRequested: z.boolean(),
  /** Element (ISA position 4), component (ISA16) and segment terminator. */
  separators: z.strictObject({ element: char, component: char, segment: char }),
  /** GS02 */
  applicationSenderCode: isaText(15),
  /** GS03 */
  applicationReceiverCode: isaText(15),
  /** GS08, for example 005010 or 004010 */
  gsVersion: isaText(12),
};

const edifactParty = z.strictObject({
  id: z.string().min(1).max(35),
  qualifier: z.string().min(1).max(4).optional(),
});

/** A UNB party (S002, S003): a UNG party plus the routing address. */
const edifactUnbParty = edifactParty.extend({
  /** S002 0008 (sender reverse routing address) or S003 0014 (recipient routing address) */
  routing: z.string().min(1).max(14).optional(),
});

// SPEC-Q-199: passwords are SecretStore references here; the writer takes resolved values.
const secretRef = z.string().min(1).max(256);

/** REQ-ENV-002 */
const edifactFields = {
  editype: z.literal('edifact'),
  /** UNA emission: always, never, or only when separators differ from the defaults. */
  unaEmission: z.enum(['always', 'never', 'when-non-default']),
  /** Syntax identifier, for example UNOC in UNOC:3 */
  syntaxIdentifier: z.string().regex(/^UNO[A-Z]$/, 'For example UNOA, UNOB or UNOC'),
  /** Syntax version number, for example 3 in UNOC:3 */
  syntaxVersion: z.enum(['1', '2', '3', '4']),
  sender: edifactUnbParty,
  recipient: edifactUnbParty,
  /** UNB S005 0022 recipient reference/password: a SecretStore reference (Q-199) */
  recipientReferenceRef: secretRef.optional(),
  /** UNB S005 0025 recipient reference/password qualifier */
  recipientReferenceQualifier: z.string().min(1).max(2).optional(),
  /** UNB application reference */
  applicationReference: z.string().min(1).max(14).optional(),
  /** UNB 0029 processing priority code, one letter */
  processingPriority: z
    .string()
    .regex(/^[A-Za-z]$/, 'One letter')
    .optional(),
  /** UNB 0031 acknowledgement request: true is written as `1` */
  acknowledgementRequest: z.boolean().optional(),
  /** UNB 0032 interchange agreement identifier */
  agreementId: z.string().min(1).max(35).optional(),
  /** UNB test indicator */
  testIndicator: z.boolean(),
  /** Present means each run of messages of one type is wrapped in UNG..UNE (Q-173). */
  groups: z
    .strictObject({
      sender: edifactParty,
      recipient: edifactParty,
      /** UNG 0058 application password: a SecretStore reference (Q-199) */
      applicationPasswordRef: secretRef.optional(),
    })
    .optional(),
  /** Repetition separator in place of the syntax version default; version 4 only (Q-172). */
  repetitionSeparator: char.optional(),
  /** UNA service characters; unset means the syntax defaults. */
  separators: z
    .strictObject({
      component: char,
      element: char,
      decimal: z.enum(['.', ',']),
      release: char,
      segment: char,
    })
    .optional(),
};

/** A complete X12 profile, as resolved for serialization. */
export const x12EnvelopeSettingsSchema = z.strictObject(x12Fields);
/** A complete EDIFACT profile, as resolved for serialization. */
export const edifactEnvelopeSettingsSchema = z.strictObject(edifactFields);

/**
 * Runs the REQ-DB-006 secret-key check on the raw input, then `schema`. The strict schemas
 * refuse an unknown key before a refinement could run and drop it from the parsed value, so a
 * password-named key would only be reported as unrecognized. Checked first, it is refused as a
 * secret and the strict parse does not run.
 */
const secretKeysFirst = <T extends z.ZodType>(schema: T) =>
  withoutSecretKeys(z.unknown()).pipe(schema);

export const completeEnvelopeSettingsSchema = secretKeysFirst(
  z.discriminatedUnion('editype', [x12EnvelopeSettingsSchema, edifactEnvelopeSettingsSchema]),
);
export type CompleteEnvelopeSettings = z.infer<typeof completeEnvelopeSettingsSchema>;

/**
 * `envelope_profile.settings`: one inheritance layer (REQ-ENV-005). Every field but
 * `editype` may be left out and is then inherited from the layer below.
 */
export const envelopeProfileSettingsSchema = secretKeysFirst(
  z.discriminatedUnion('editype', [
    x12EnvelopeSettingsSchema.partial().required({ editype: true }),
    edifactEnvelopeSettingsSchema.partial().required({ editype: true }),
  ]),
);
export type EnvelopeProfileSettings = z.infer<typeof envelopeProfileSettingsSchema>;

type Layer = EnvelopeProfileSettings | null | undefined;

/**
 * Merges envelope settings layers key by key (REQ-ENV-005): partner override over
 * editype default over tenant default. A key left out (or undefined) in a higher
 * layer is inherited; nested objects such as `separators` are replaced as a whole.
 * Validate the result with `completeEnvelopeSettingsSchema` before serializing.
 */
export function resolveEnvelopeSettings(
  tenantDefault: Layer,
  editypeDefault: Layer,
  partnerOverride: Layer,
): EnvelopeProfileSettings {
  const layers = [tenantDefault, editypeDefault, partnerOverride].filter(
    (layer): layer is EnvelopeProfileSettings => layer !== null && layer !== undefined,
  );
  const first = layers[0];
  if (first === undefined) {
    throw new SpurError('CONFIG_INVALID', 'No envelope settings to resolve');
  }
  const merged: Record<string, unknown> = {};
  for (const layer of layers) {
    if (layer.editype !== first.editype) {
      throw new SpurError('CONFIG_INVALID', 'Envelope settings layers have different editypes', {
        details: { editypes: layers.map((l) => l.editype) },
      });
    }
    for (const [key, value] of Object.entries(layer)) {
      if (value !== undefined) merged[key] = value;
    }
  }
  // Every layer passed the same discriminant, so the merge has that variant's keys only.
  return merged as EnvelopeProfileSettings;
}
