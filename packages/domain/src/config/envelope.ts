import { z } from 'zod';
import { SpurError } from '../errors.ts';
import { hookReferenceSchema } from './hooks.ts';
import { withoutSecretKeys } from './secrets.ts';

const char = z.string().length(1);
const isaCode = z.string().regex(/^[0-9A-Z]{2}$/, 'Two upper-case letters or digits');
const isaText = (max: number) => z.string().min(1).max(max);

/** X12 versions supported in v1 (REQ-ENV-001). */
export const X12_VERSIONS = ['00401', '00501'] as const;

/** GS01 derived from the transaction set (REQ-ENV-001). A profile cannot change these (Q-335). */
export const X12_FUNCTIONAL_IDS: Readonly<Record<string, string>> = Object.freeze({
  '850': 'PO',
  '810': 'IN',
  '856': 'SH',
  '997': 'FA',
  '999': 'FA',
});

/** The highest number ISA13, GS06 and ST02 hold (REQ-ENV-003). */
export const X12_CONTROL_NUMBER_MAX = 999_999_999;
/** The highest number UNB 0020 and UNH 0062 hold (REQ-ENV-003). */
export const EDIFACT_CONTROL_NUMBER_MAX = 99_999_999_999_999;

const limit = (max: number) => z.number().int().min(1).max(max).optional();

/**
 * GS01 for a transaction set the engine derives none for (REQ-ENV-001, Q-274 point 3). SPEC-Q-335:
 * the derived ids cannot be changed, so their keys are refused.
 */
const functionalIds = z
  .record(
    z.string().regex(/^[0-9]{3}$/, 'A transaction set id of three digits'),
    z.string().regex(/^[A-Z]{2}$/, 'Two upper-case letters'),
  )
  .superRefine((ids, ctx) => {
    for (const set of Object.keys(ids)) {
      if (Object.hasOwn(X12_FUNCTIONAL_IDS, set)) {
        ctx.addIssue({
          code: 'custom',
          path: [set],
          message: `The functional id of transaction set ${set} is derived and cannot be set`,
        });
      }
    }
  });

/**
 * SPEC-Q-387: the envelope addresses an X12 profile may list for its override hook, each mapped to
 * the settings field the override replaces (a dotted path into the settings).
 */
export const X12_OVERRIDABLE_ADDRESSES: Readonly<Record<string, string>> = Object.freeze({
  ISA01: 'authorizationQualifier',
  ISA02: 'authorizationInformation',
  ISA03: 'securityQualifier',
  ISA04: 'securityInformation',
  ISA05: 'senderQualifier',
  ISA06: 'senderId',
  ISA07: 'receiverQualifier',
  ISA08: 'receiverId',
  GS02: 'applicationSenderCode',
  GS03: 'applicationReceiverCode',
});

/**
 * X12 addresses the engine owns and a profile can never list (CR-030 decision 2, SPEC-Q-387):
 * control numbers, counts, and envelope dates and times.
 */
export const X12_ENGINE_OWNED_ADDRESSES: readonly string[] = Object.freeze([
  'ISA13',
  'GS06',
  'ST02',
  'SE01',
  'GE01',
  'IEA01',
  'ISA09',
  'ISA10',
  'GS04',
  'GS05',
]);

/** SPEC-Q-387: the EDIFACT addresses a profile may list, each mapped to the field it replaces. */
export const EDIFACT_OVERRIDABLE_ADDRESSES: Readonly<Record<string, string>> = Object.freeze({
  'UNB.S002.0004': 'sender.id',
  'UNB.S002.0007': 'sender.qualifier',
  'UNB.S002.0008': 'sender.routing',
  'UNB.S003.0010': 'recipient.id',
  'UNB.S003.0007': 'recipient.qualifier',
  'UNB.S003.0014': 'recipient.routing',
  'UNB.0026': 'applicationReference',
  'UNB.0029': 'processingPriority',
  'UNB.0032': 'agreementId',
  'UNG.S006.0040': 'groups.sender.id',
  'UNG.S006.0007': 'groups.sender.qualifier',
  'UNG.S007.0044': 'groups.recipient.id',
  'UNG.S007.0007': 'groups.recipient.qualifier',
});

/** EDIFACT addresses the engine owns (CR-030 decision 2, SPEC-Q-387). */
export const EDIFACT_ENGINE_OWNED_ADDRESSES: readonly string[] = Object.freeze([
  'UNB.0020',
  'UNG.0048',
  'UNH.0062',
  'UNT.0074',
  'UNE.0060',
  'UNZ.0036',
  'UNB.S004.0017',
  'UNB.S004.0019',
  'UNG.S004.0017',
  'UNG.S004.0019',
]);

/**
 * `overridableFields` of one editype: unique addresses from its listable set. An engine-owned
 * address is refused as engine-owned (CR-030 decision 2); any other unlisted one as unknown.
 */
const overridableFields = (listable: Readonly<Record<string, string>>, owned: readonly string[]) =>
  z.array(z.string()).superRefine((addresses, ctx) => {
    const seen = new Set<string>();
    addresses.forEach((address, i) => {
      if (owned.includes(address)) {
        ctx.addIssue({
          code: 'custom',
          path: [i],
          message: `${address} is engine-owned and cannot be overridden`,
        });
      } else if (!Object.hasOwn(listable, address)) {
        ctx.addIssue({
          code: 'custom',
          path: [i],
          message: `${address} is not an address a profile may list for an override hook`,
        });
      } else if (seen.has(address)) {
        ctx.addIssue({ code: 'custom', path: [i], message: `${address} is listed twice` });
      }
      seen.add(address);
    });
  });

/**
 * REQ-ENV-001. ISA15 comes from the artifact's test flag, so it is not stored. GS01 is derived from
 * the transaction set; only sets without a derived id take theirs from `functionalIds`.
 */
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
  /**
   * Wrap-around limit per level (REQ-ENV-003, Q-274 point 2): the number after the limit is 1. Unset
   * means the highest number the element holds.
   */
  controlNumberLimits: z
    .strictObject({
      isa: limit(X12_CONTROL_NUMBER_MAX),
      gs: limit(X12_CONTROL_NUMBER_MAX),
      st: limit(X12_CONTROL_NUMBER_MAX),
    })
    .optional(),
  /** GS01 by transaction set, for sets other than 850, 810, 856, 997 and 999. */
  functionalIds: functionalIds.optional(),
  /** The hook that may override the listed addresses (CR-030 decision 4, SPEC-Q-385). */
  overrideHook: hookReferenceSchema.optional(),
  /** Addresses the override hook may set (CR-030 decision 2, SPEC-Q-387). */
  overridableFields: overridableFields(
    X12_OVERRIDABLE_ADDRESSES,
    X12_ENGINE_OWNED_ADDRESSES,
  ).optional(),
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
  /**
   * Wrap-around limit per level (REQ-ENV-003, Q-274 point 2): the number after the limit is 1. Unset
   * means the highest number the element holds.
   */
  controlNumberLimits: z
    .strictObject({
      unb: limit(EDIFACT_CONTROL_NUMBER_MAX),
      unh: limit(EDIFACT_CONTROL_NUMBER_MAX),
    })
    .optional() /** The hook that may override the listed addresses (CR-030 decision 4, SPEC-Q-385). */,
  overrideHook: hookReferenceSchema.optional(),
  /** Addresses the override hook may set (CR-030 decision 2, SPEC-Q-387). */
  overridableFields: overridableFields(
    EDIFACT_OVERRIDABLE_ADDRESSES,
    EDIFACT_ENGINE_OWNED_ADDRESSES,
  ).optional(),
};

/** The highest IDoc number `DOCNUM` holds: 16 digits (section 9), past a JSON number's range. */
export const IDOC_NUMBER_MAX = 9_999_999_999_999_999n;

/** One side of an IDoc control record: port, partner type and partner number (section 9). */
const idocParty = z.strictObject({
  /** SNDPOR or RCVPOR */
  port: z.string().min(1).max(10),
  /** SNDPRT or RCVPRT, for example LS */
  partnerType: z.string().min(1).max(2),
  /** SNDPRN or RCVPRN */
  partnerNumber: z.string().min(1).max(10),
});

/**
 * Section 9 "Envelope data" (WP-704): the control record fields a profile sets. DOCNUM comes from
 * the counter `ctl:idoc:document:<partnerId>` (Q-742 point 5).
 */
const idocFields = {
  editype: z.literal('idoc'),
  sender: idocParty,
  receiver: idocParty,
  /** MESTYP, the logical message type */
  messageType: z.string().min(1).max(6),
  /** IDOCTYP, the basic type */
  basicType: z.string().min(1).max(8),
  /** CIMTYP, the extension */
  extension: z.string().min(1).max(8).optional(),
  /** Wrap-around limit of the IDoc number (REQ-ENV-003); unset means `IDOC_NUMBER_MAX`. */
  controlNumberLimits: z.strictObject({ document: limit(Number.MAX_SAFE_INTEGER) }).optional(),
};

/** A complete IDoc profile, as resolved for serialization. */
export const idocProfileSchema = z.strictObject(idocFields);

/** The highest sender's transmission reference STX element 5 holds: `X(14)` (section 9). */
export const TRADACOMS_TRANSMISSION_MAX = 99_999_999_999_999;

const tradacomsText = (max: number) => z.string().min(1).max(max);

/** An engine message type of TRADACOMS: MHD type `X(6)` and version `9(1)` joined by `_`. */
const tradacomsMessageType = z
  .string()
  .regex(/^[A-Z0-9]{1,6}_[0-9]$/, 'A message type is up to 6 letters or digits, _ and a digit');

/**
 * WP-703b, Q-895 option A: the message types that open and close a file. Any other message type of
 * a file group is a detail. `trailers` lists each type once, in the order they are written, and
 * never the header.
 */
const tradacomsFile = z
  .strictObject({
    header: tradacomsMessageType.optional(),
    trailers: z.array(tradacomsMessageType).max(20).optional(),
  })
  .superRefine(({ header, trailers = [] }, ctx) => {
    trailers.forEach((type, i) => {
      if (trailers.indexOf(type) !== i) {
        ctx.addIssue({
          code: 'custom',
          path: ['trailers', i],
          message: 'A trailer is listed twice',
        });
      } else if (type === header) {
        ctx.addIssue({
          code: 'custom',
          path: ['trailers', i],
          message: 'A trailer cannot be the header',
        });
      }
    });
  });

/**
 * Section 9 "TRADACOMS" and Q-741 point 3 (WP-703): the STX fields a profile sets. Element 5, the
 * sender's transmission reference, comes from the counter `ctl:tradacoms:transmission:<partnerId>`;
 * MHD message references run 1..n in each transmission without a counter (Q-825). The syntax has
 * no test indicator; the leg's test flag selects the profile.
 */
const tradacomsFields = {
  editype: z.literal('tradacoms'),
  /** STX element 1, the syntax rules identifier `X(4)`, for example `ANA` or `ANAA`; version is 1. */
  syntaxIdentifier: tradacomsText(4),
  /** STX element 2: the sender's code (a location number) and name, at least one of the two. */
  sender: z
    .strictObject({ code: tradacomsText(14).optional(), name: tradacomsText(35).optional() })
    .refine((s) => s.code !== undefined || s.name !== undefined, 'Set the code, the name or both'),
  /** STX element 3: the receiver's code, required, and name. */
  receiver: z.strictObject({ code: tradacomsText(14), name: tradacomsText(35).optional() }),
  /** STX element 6, the receiver's transmission reference. */
  receiverReference: tradacomsText(14).optional(),
  /** STX element 7, the application reference. */
  applicationReference: tradacomsText(14).optional(),
  /** STX element 8, the transmission priority code. */
  priority: z.string().length(1).optional(),
  /** Wraps the messages of a transmission in one BAT..EOB batch; unset means no batch. */
  batches: z.boolean().optional(),
  /**
   * The header and trailer message types of a file (WP-703b, Q-895). Unset means a file is written
   * in output order with no role checks. A layer that sets it replaces it whole (REQ-ENV-005).
   */
  file: tradacomsFile.optional(),
  /** Wrap-around limit of STX element 5 (REQ-ENV-003); unset means `TRADACOMS_TRANSMISSION_MAX`. */
  controlNumberLimits: z
    .strictObject({ transmission: limit(TRADACOMS_TRANSMISSION_MAX) })
    .optional(),
};

/** A complete TRADACOMS profile, as resolved for serialization. */
export const tradacomsProfileSchema = z.strictObject(tradacomsFields);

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
  z.discriminatedUnion('editype', [
    x12EnvelopeSettingsSchema,
    edifactEnvelopeSettingsSchema,
    idocProfileSchema,
    tradacomsProfileSchema,
  ]),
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
    idocProfileSchema.partial().required({ editype: true }),
    tradacomsProfileSchema.partial().required({ editype: true }),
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
