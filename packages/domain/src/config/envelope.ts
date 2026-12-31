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
 * GS01 for a transaction set the engine derives none for (REQ-ENV-001, Q-274 point 3, Q-1181). SPEC-Q-335:
 * the derived ids cannot be changed, so their keys are refused. SPEC-Q-1193: a key is any set id the
 * grammar format allows (`syntax.transactionSetId`), such as an invented `ZZ1`; a value is two
 * upper-case letters or digits, and never `FA`, which marks an acknowledgement group.
 */
const functionalIds = z
  .record(
    z.string().regex(/^[A-Z0-9]{3}$/, 'A transaction set id of three upper-case letters or digits'),
    z.string().regex(/^[A-Z0-9]{2}$/, 'Two upper-case letters or digits'),
  )
  .superRefine((ids, ctx) => {
    for (const [set, id] of Object.entries(ids)) {
      if (Object.hasOwn(X12_FUNCTIONAL_IDS, set)) {
        ctx.addIssue({
          code: 'custom',
          path: [set],
          message: `The functional id of transaction set ${set} is derived and cannot be set`,
        });
      } else if (id === 'FA') {
        ctx.addIssue({
          code: 'custom',
          path: [set],
          message: 'FA is the functional id of acknowledgements and cannot be set',
        });
      }
    }
  });

/**
 * GS01 of transaction set `set` (REQ-ENV-001): the profile's `functionalIds` entry, then the derived
 * id of 850, 810, 856, 997 and 999, else `undefined`. The schema refuses entries for derived sets
 * (SPEC-Q-335, SPEC-Q-1193), so an entry never changes a derived id. The envelope step, the merge
 * flush and the guide's examples all resolve GS01 here.
 */
export function x12FunctionalId(
  set: string | undefined,
  functionalIds: Readonly<Record<string, string>> | undefined,
): string | undefined {
  if (set === undefined) return undefined;
  if (functionalIds !== undefined && Object.hasOwn(functionalIds, set)) return functionalIds[set];
  return Object.hasOwn(X12_FUNCTIONAL_IDS, set) ? X12_FUNCTIONAL_IDS[set] : undefined;
}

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
  editype: z.literal('x12').describe('Envelope standard of the profile: x12.'),
  /** ISA01 */
  authorizationQualifier: isaCode.describe(
    'ISA01: two upper-case letters or digits saying what kind of value ISA02 holds.',
  ),
  /** ISA02 */
  authorizationInformation: isaText(10).describe(
    'ISA02: authorization value agreed with the partner, 1 to 10 characters.',
  ),
  /** ISA03 */
  securityQualifier: isaCode.describe(
    'ISA03: two upper-case letters or digits saying what kind of value ISA04 holds.',
  ),
  /** ISA04 */
  securityInformation: isaText(10).describe(
    'ISA04: security value agreed with the partner, 1 to 10 characters.',
  ),
  /** ISA05 */
  senderQualifier: isaCode.describe(
    'ISA05: two upper-case letters or digits saying what kind of id ISA06 is.',
  ),
  /** ISA06 */
  senderId: isaText(15).describe('ISA06: our id as the interchange sender, 1 to 15 characters.'),
  /** ISA07 */
  receiverQualifier: isaCode.describe(
    'ISA07: two upper-case letters or digits saying what kind of id ISA08 is.',
  ),
  /** ISA08 */
  receiverId: isaText(15).describe(
    "ISA08: the partner's id as the interchange receiver, 1 to 15 characters.",
  ),
  /** ISA11 for 00501 */
  repetitionSeparator: char.describe(
    'ISA11 in version 00501: the one character between repeats of an element.',
  ),
  /** ISA12 */
  version: z.enum(X12_VERSIONS).describe('ISA12: interchange version, 00401 or 00501.'),
  /** ISA14 */
  acknowledgementRequested: z
    .boolean()
    .describe('ISA14: ask the partner to answer each interchange with a TA1.'),
  /** Element (ISA position 4), component (ISA16) and segment terminator. */
  separators: z
    .strictObject({
      element: char.describe(
        'Character between elements, one character; it follows ISA at position 4.',
      ),
      component: char.describe('Character between components, one character; written to ISA16.'),
      segment: char.describe('Character that ends each segment, one character.'),
    })
    .describe('The three delimiter characters the interchange is written with.'),
  /** GS02 */
  applicationSenderCode: isaText(15).describe(
    'GS02: our application code as the group sender, 1 to 15 characters.',
  ),
  /** GS03 */
  applicationReceiverCode: isaText(15).describe(
    "GS03: the partner's application code as the group receiver, 1 to 15 characters.",
  ),
  /** GS08, for example 005010 or 004010 */
  gsVersion: isaText(12).describe(
    'GS08: version of the functional group, for example 005010 or 004010; 1 to 12 characters.',
  ),
  /**
   * Wrap-around limit per level (REQ-ENV-003, Q-274 point 2): the number after the limit is 1. Unset
   * means the highest number the element holds.
   */
  controlNumberLimits: z
    .strictObject({
      isa: limit(X12_CONTROL_NUMBER_MAX).describe(
        'Highest ISA13 interchange control number, at most 999999999. Unset means 999999999.',
      ),
      gs: limit(X12_CONTROL_NUMBER_MAX).describe(
        'Highest GS06 group control number, at most 999999999. Unset means 999999999.',
      ),
      st: limit(X12_CONTROL_NUMBER_MAX).describe(
        'Highest ST02 transaction set control number, at most 999999999. Unset means 999999999.',
      ),
    })
    .optional()
    .describe(
      'Wrap-around limit of each control number level: the number after the limit is 1 (REQ-ENV-003).',
    ),
  /** GS01 by transaction set, for sets other than 850, 810, 856, 997 and 999 (SPEC-Q-1193). */
  functionalIds: functionalIds
    .optional()
    .describe(
      'GS01 functional id by transaction set: a set id of three upper-case letters or digits, such as 855 or ZZ1, to two upper-case letters or digits. Only for sets other than 850, 810, 856, 997 and 999, whose ids are derived; FA is never set.',
    ),
  /** The hook that may override the listed addresses (CR-030 decision 4, SPEC-Q-385). */
  overrideHook: hookReferenceSchema
    .optional()
    .describe('A hook script that may set the addresses listed in overridableFields.'),
  /** Addresses the override hook may set (CR-030 decision 2, SPEC-Q-387). */
  overridableFields: overridableFields(X12_OVERRIDABLE_ADDRESSES, X12_ENGINE_OWNED_ADDRESSES)
    .optional()
    .describe(
      'Addresses the override hook may set, each once: ISA01 to ISA08, GS02 and GS03. Control numbers, counts, dates and times are never listed.',
    ),
};

/** A UNG party (S006, S007), described with the addresses of its id and qualifier. */
const edifactParty = (id: string, qualifier: string) =>
  z.strictObject({
    id: z.string().min(1).max(35).describe(`${id}: party id, 1 to 35 characters.`),
    qualifier: z
      .string()
      .min(1)
      .max(4)
      .optional()
      .describe(`${qualifier}: code qualifying the id, 1 to 4 characters. Unset leaves it empty.`),
  });

/** A UNB party (S002, S003): a UNG party plus the routing address. */
const edifactUnbParty = (id: string, qualifier: string, routing: string) =>
  edifactParty(id, qualifier).extend({
    /** S002 0008 (sender reverse routing address) or S003 0014 (recipient routing address) */
    routing: z
      .string()
      .min(1)
      .max(14)
      .optional()
      .describe(`${routing}, 1 to 14 characters. Unset leaves it empty.`),
  });

// SPEC-Q-199: passwords are SecretStore references here; the writer takes resolved values.
const secretRef = z.string().min(1).max(256);

/** REQ-ENV-002 */
const edifactFields = {
  editype: z.literal('edifact').describe('Envelope standard of the profile: edifact.'),
  /** UNA emission: always, never, or only when separators differ from the defaults. */
  unaEmission: z
    .enum(['always', 'never', 'when-non-default'])
    .describe(
      'When to write the UNA segment: always, never, or when-non-default (only when the separators differ from the syntax defaults).',
    ),
  /** Syntax identifier, for example UNOC in UNOC:3 */
  syntaxIdentifier: z
    .string()
    .regex(/^UNO[A-Z]$/, 'For example UNOA, UNOB or UNOC')
    .describe('UNB syntax identifier: UNO and one letter, for example UNOC in UNOC:3.'),
  /** Syntax version number, for example 3 in UNOC:3 */
  syntaxVersion: z
    .enum(['1', '2', '3', '4'])
    .describe('UNB syntax version number, 1 to 4, for example 3 in UNOC:3.'),
  sender: edifactUnbParty(
    'UNB S002 0004',
    'UNB S002 0007',
    'UNB S002 0008 reverse routing address',
  ).describe('UNB S002: us, as the interchange sender.'),
  recipient: edifactUnbParty(
    'UNB S003 0010',
    'UNB S003 0007',
    'UNB S003 0014 routing address',
  ).describe('UNB S003: the partner, as the interchange recipient.'),
  /** UNB S005 0022 recipient reference/password: a SecretStore reference (Q-199) */
  recipientReferenceRef: secretRef
    .optional()
    .describe(
      'UNB S005 0022: SecretStore reference to the recipient reference or password, never the value. Unset leaves it empty.',
    ),
  /** UNB S005 0025 recipient reference/password qualifier */
  recipientReferenceQualifier: z
    .string()
    .min(1)
    .max(2)
    .optional()
    .describe('UNB S005 0025: qualifier of the recipient reference, 1 or 2 characters.'),
  /** UNB application reference */
  applicationReference: z
    .string()
    .min(1)
    .max(14)
    .optional()
    .describe('UNB 0026: application reference, 1 to 14 characters. Unset leaves it empty.'),
  /** UNB 0029 processing priority code, one letter */
  processingPriority: z
    .string()
    .regex(/^[A-Za-z]$/, 'One letter')
    .optional()
    .describe('UNB 0029: processing priority code, one letter. Unset leaves it empty.'),
  /** UNB 0031 acknowledgement request: true is written as `1` */
  acknowledgementRequest: z
    .boolean()
    .optional()
    .describe(
      'UNB 0031: ask the partner to acknowledge the interchange; on is written as 1. Unset leaves it empty.',
    ),
  /** UNB 0032 interchange agreement identifier */
  agreementId: z
    .string()
    .min(1)
    .max(35)
    .optional()
    .describe(
      'UNB 0032: id of the interchange agreement, 1 to 35 characters. Unset leaves it empty.',
    ),
  /** UNB test indicator */
  testIndicator: z.boolean().describe('UNB test indicator: mark each interchange as a test.'),
  /** Present means each run of messages of one type is wrapped in UNG..UNE (Q-173). */
  groups: z
    .strictObject({
      sender: edifactParty('UNG S006 0040', 'UNG S006 0007').describe(
        'UNG S006: us, as the group sender.',
      ),
      recipient: edifactParty('UNG S007 0044', 'UNG S007 0007').describe(
        'UNG S007: the partner, as the group recipient.',
      ),
      /** UNG 0058 application password: a SecretStore reference (Q-199) */
      applicationPasswordRef: secretRef
        .optional()
        .describe(
          'UNG 0058: SecretStore reference to the application password, never the value. Unset leaves it empty.',
        ),
    })
    .optional()
    .describe(
      'Wrap each run of consecutive messages of one type in a UNG..UNE group. Unset means no groups.',
    ),
  /** Repetition separator in place of the syntax version default; version 4 only (Q-172). */
  repetitionSeparator: char
    .optional()
    .describe(
      'Character between repeats of an element, in place of the syntax default; syntax version 4 only.',
    ),
  /** UNA service characters; unset means the syntax defaults. */
  separators: z
    .strictObject({
      component: char.describe('Character between components, one character.'),
      element: char.describe('Character between elements, one character.'),
      decimal: z.enum(['.', ',']).describe('Decimal mark: . or ,.'),
      release: char.describe('Character that escapes a separator in the data, one character.'),
      segment: char.describe('Character that ends each segment, one character.'),
    })
    .optional()
    .describe('Service characters written to UNA. Unset means the syntax defaults.'),
  /**
   * Wrap-around limit per level (REQ-ENV-003, Q-274 point 2): the number after the limit is 1. Unset
   * means the highest number the element holds.
   */
  controlNumberLimits: z
    .strictObject({
      unb: limit(EDIFACT_CONTROL_NUMBER_MAX).describe(
        'Highest UNB 0020 interchange reference, at most 99999999999999. Unset means 99999999999999.',
      ),
      unh: limit(EDIFACT_CONTROL_NUMBER_MAX).describe(
        'Highest UNH 0062 message reference, at most 99999999999999. Unset means 99999999999999.',
      ),
    })
    .optional()
    .describe(
      'Wrap-around limit of each control number level: the number after the limit is 1 (REQ-ENV-003).',
    ),
  /** The hook that may override the listed addresses (CR-030 decision 4, SPEC-Q-385). */
  overrideHook: hookReferenceSchema
    .optional()
    .describe('A hook script that may set the addresses listed in overridableFields.'),
  /** Addresses the override hook may set (CR-030 decision 2, SPEC-Q-387). */
  overridableFields: overridableFields(
    EDIFACT_OVERRIDABLE_ADDRESSES,
    EDIFACT_ENGINE_OWNED_ADDRESSES,
  )
    .optional()
    .describe(
      'Addresses the override hook may set, each once, such as UNB.S002.0004: the UNB and UNG party parts, UNB.0026, UNB.0029 and UNB.0032. Control numbers, counts, dates and times are never listed.',
    ),
};

/** The highest IDoc number `DOCNUM` holds: 16 digits (section 9), past a JSON number's range. */
export const IDOC_NUMBER_MAX = 9_999_999_999_999_999n;

/** One side of an IDoc control record: port, partner type and partner number (section 9). */
const idocParty = z.strictObject({
  /** SNDPOR or RCVPOR */
  port: z
    .string()
    .min(1)
    .max(10)
    .describe('Port: SNDPOR for the sender, RCVPOR for the receiver; 1 to 10 characters.'),
  /** SNDPRT or RCVPRT, for example LS */
  partnerType: z
    .string()
    .min(1)
    .max(2)
    .describe(
      'Partner type: SNDPRT for the sender, RCVPRT for the receiver, for example LS; 1 or 2 characters.',
    ),
  /** SNDPRN or RCVPRN */
  partnerNumber: z
    .string()
    .min(1)
    .max(10)
    .describe(
      'Partner number: SNDPRN for the sender, RCVPRN for the receiver; 1 to 10 characters.',
    ),
});

/**
 * Section 9 "Envelope data" (WP-704): the control record fields a profile sets. DOCNUM comes from
 * the counter `ctl:idoc:document:<partnerId>` (Q-742 point 5).
 */
const idocFields = {
  editype: z.literal('idoc').describe('Envelope standard of the profile: idoc.'),
  sender: idocParty.describe('Sender fields of the IDoc control record: us.'),
  receiver: idocParty.describe('Receiver fields of the IDoc control record: the partner.'),
  /** MESTYP, the logical message type */
  messageType: z
    .string()
    .min(1)
    .max(6)
    .describe('MESTYP: the logical message type, 1 to 6 characters.'),
  /** IDOCTYP, the basic type */
  basicType: z.string().min(1).max(8).describe('IDOCTYP: the basic type, 1 to 8 characters.'),
  /** CIMTYP, the extension */
  extension: z
    .string()
    .min(1)
    .max(8)
    .optional()
    .describe('CIMTYP: the extension of the basic type, 1 to 8 characters. Unset means none.'),
  /** Wrap-around limit of the IDoc number (REQ-ENV-003); unset means `IDOC_NUMBER_MAX`. */
  controlNumberLimits: z
    .strictObject({
      document: limit(Number.MAX_SAFE_INTEGER).describe(
        'Highest DOCNUM, the IDoc number; the number after it is 1. Unset means 9999999999999999.',
      ),
    })
    .optional()
    .describe('Wrap-around limit of the IDoc number (REQ-ENV-003).'),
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
    header: tradacomsMessageType
      .optional()
      .describe(
        'Message type that opens a file: up to 6 letters or digits, _ and the version digit. Unset means none.',
      ),
    trailers: z
      .array(tradacomsMessageType)
      .max(20)
      .optional()
      .describe(
        'Message types that close a file, each once and never the header, in the order they are written; up to 20.',
      ),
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
  editype: z.literal('tradacoms').describe('Envelope standard of the profile: tradacoms.'),
  /** STX element 1, the syntax rules identifier `X(4)`, for example `ANA` or `ANAA`; version is 1. */
  syntaxIdentifier: tradacomsText(4).describe(
    'STX element 1: syntax rules id, up to 4 characters, for example ANA or ANAA. The version written is always 1.',
  ),
  /** STX element 2: the sender's code (a location number) and name, at least one of the two. */
  sender: z
    .strictObject({
      code: tradacomsText(14)
        .optional()
        .describe('Our code, a location number; up to 14 characters.'),
      name: tradacomsText(35).optional().describe('Our name, up to 35 characters.'),
    })
    .refine((s) => s.code !== undefined || s.name !== undefined, 'Set the code, the name or both')
    .describe('STX element 2: us, as the sender. Set the code, the name or both.'),
  /** STX element 3: the receiver's code, required, and name. */
  receiver: z
    .strictObject({
      code: tradacomsText(14).describe(
        "The partner's code, a location number; up to 14 characters.",
      ),
      name: tradacomsText(35).optional().describe("The partner's name, up to 35 characters."),
    })
    .describe('STX element 3: the partner, as the receiver. The code is required.'),
  /** STX element 6, the receiver's transmission reference. */
  receiverReference: tradacomsText(14)
    .optional()
    .describe("STX element 6: the receiver's transmission reference, up to 14 characters."),
  /** STX element 7, the application reference. */
  applicationReference: tradacomsText(14)
    .optional()
    .describe('STX element 7: application reference, up to 14 characters.'),
  /** STX element 8, the transmission priority code. */
  priority: z
    .string()
    .length(1)
    .optional()
    .describe('STX element 8: transmission priority code, one character.'),
  /** Wraps the messages of a transmission in one BAT..EOB batch; unset means no batch. */
  batches: z
    .boolean()
    .optional()
    .describe('Wrap the messages of a transmission in one BAT..EOB batch. Unset means no batch.'),
  /**
   * The header and trailer message types of a file (WP-703b, Q-895). Unset means a file is written
   * in output order with no role checks. A layer that sets it replaces it whole (REQ-ENV-005).
   */
  file: tradacomsFile
    .optional()
    .describe(
      'The header and trailer message types of a file. Unset writes a file in output order with no role checks. A layer that sets it replaces it whole.',
    ),
  /** Wrap-around limit of STX element 5 (REQ-ENV-003); unset means `TRADACOMS_TRANSMISSION_MAX`. */
  controlNumberLimits: z
    .strictObject({
      transmission: limit(TRADACOMS_TRANSMISSION_MAX).describe(
        "Highest STX element 5, the sender's transmission reference; the number after it is 1. Unset means 99999999999999.",
      ),
    })
    .optional()
    .describe('Wrap-around limit of the transmission reference (REQ-ENV-003).'),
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
