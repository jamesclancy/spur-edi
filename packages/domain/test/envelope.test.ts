import { describe, expect, it } from 'vitest';
import {
  completeEnvelopeSettingsSchema,
  edifactEnvelopeSettingsSchema,
  envelopeProfileSettingsSchema,
  idocProfileSchema,
  resolveEnvelopeSettings,
  TRADACOMS_TRANSMISSION_MAX,
  tradacomsProfileSchema,
  x12EnvelopeSettingsSchema,
  x12FunctionalId,
} from '../src/config/envelope.ts';
import { findSecretKeys } from '../src/config/secrets.ts';

const SECRET_MESSAGE =
  'Secrets cannot be stored in configuration; use a secret reference (REQ-DB-006)';

const X12 = {
  editype: 'x12',
  authorizationQualifier: '00',
  authorizationInformation: 'NONE',
  securityQualifier: '00',
  securityInformation: 'NONE',
  senderQualifier: 'ZZ',
  senderId: 'SPURSENDER',
  receiverQualifier: '01',
  receiverId: '123456789',
  repetitionSeparator: '^',
  version: '00501',
  acknowledgementRequested: true,
  separators: { element: '*', component: ':', segment: '~' },
  applicationSenderCode: 'SPUR',
  applicationReceiverCode: 'ACME',
  gsVersion: '005010',
} as const;

const EDIFACT = {
  editype: 'edifact',
  unaEmission: 'when-non-default',
  syntaxIdentifier: 'UNOC',
  syntaxVersion: '3',
  sender: { id: '5412345000013', qualifier: '14' },
  recipient: { id: '4012345000094', qualifier: '14' },
  applicationReference: 'ORDERS',
  testIndicator: false,
  groups: { sender: { id: 'SPUR' }, recipient: { id: 'ACME', qualifier: 'ZZ' } },
  separators: { component: ':', element: '+', decimal: '.', release: '?', segment: "'" },
} as const;

describe('envelope_profile.settings', () => {
  it('REQ-ENV-001 accepts a complete X12 profile', () => {
    expect(x12EnvelopeSettingsSchema.parse(X12)).toEqual(X12);
    expect(completeEnvelopeSettingsSchema.parse(X12)).toEqual(X12);
    expect(envelopeProfileSettingsSchema.parse(X12)).toEqual(X12);
    expect(completeEnvelopeSettingsSchema.parse({ ...X12, version: '00401' }).editype).toBe('x12');
  });

  it('REQ-ENV-002 accepts a complete EDIFACT profile', () => {
    expect(edifactEnvelopeSettingsSchema.parse(EDIFACT)).toEqual(EDIFACT);
    expect(completeEnvelopeSettingsSchema.parse(EDIFACT)).toEqual(EDIFACT);
    expect(envelopeProfileSettingsSchema.parse(EDIFACT)).toEqual(EDIFACT);
  });

  it.each(['00301', '00601', '5010', '', 401])('REQ-ENV-001 rejects X12 version %j', (version) => {
    expect(completeEnvelopeSettingsSchema.safeParse({ ...X12, version }).success).toBe(false);
    expect(envelopeProfileSettingsSchema.safeParse({ editype: 'x12', version }).success).toBe(
      false,
    );
  });

  it('REQ-ENV-001 REQ-ENV-002 rejects incomplete, mixed and malformed profiles', () => {
    const { receiverId: _r, ...noReceiver } = X12;
    expect(completeEnvelopeSettingsSchema.safeParse(noReceiver).success).toBe(false);
    expect(
      completeEnvelopeSettingsSchema.safeParse({ ...X12, unaEmission: 'always' }).success,
    ).toBe(false);
    expect(completeEnvelopeSettingsSchema.safeParse({ ...X12, senderQualifier: 'z' }).success).toBe(
      false,
    );
    expect(
      completeEnvelopeSettingsSchema.safeParse({ ...X12, repetitionSeparator: '^^' }).success,
    ).toBe(false);
    expect(
      completeEnvelopeSettingsSchema.safeParse({ ...EDIFACT, syntaxIdentifier: 'ABCD' }).success,
    ).toBe(false);
    expect(
      completeEnvelopeSettingsSchema.safeParse({ ...EDIFACT, unaEmission: 'sometimes' }).success,
    ).toBe(false);
    expect(envelopeProfileSettingsSchema.safeParse({ editype: 'xml' }).success).toBe(false);
    expect(envelopeProfileSettingsSchema.safeParse({ senderId: 'x' }).success).toBe(false);
  });

  it('REQ-ENV-005 a stored layer may be partial', () => {
    expect(
      envelopeProfileSettingsSchema.parse({ editype: 'edifact', testIndicator: true }),
    ).toEqual({
      editype: 'edifact',
      testIndicator: true,
    });
  });
});

describe('resolveEnvelopeSettings', () => {
  it('REQ-ENV-005 partner override beats editype default beats tenant default, key by key', () => {
    const resolved = resolveEnvelopeSettings(
      { ...X12, receiverId: 'TENANT', applicationReceiverCode: 'TENANT', gsVersion: '004010' },
      { editype: 'x12', receiverId: 'EDITYPE', applicationReceiverCode: 'EDITYPE' },
      { editype: 'x12', receiverId: 'PARTNER' },
    );
    expect(resolved).toEqual({
      ...X12,
      receiverId: 'PARTNER',
      applicationReceiverCode: 'EDITYPE',
      gsVersion: '004010',
    });
    expect(completeEnvelopeSettingsSchema.safeParse(resolved).success).toBe(true);
  });

  it('REQ-ENV-005 missing layers and undefined keys inherit', () => {
    expect(
      resolveEnvelopeSettings(undefined, EDIFACT, { editype: 'edifact', testIndicator: undefined }),
    ).toEqual(EDIFACT);
    expect(
      resolveEnvelopeSettings(null, null, { editype: 'edifact', testIndicator: true }),
    ).toEqual({
      editype: 'edifact',
      testIndicator: true,
    });
  });

  it('REQ-ENV-005 replaces nested objects as a whole', () => {
    const resolved = resolveEnvelopeSettings(X12, null, {
      editype: 'x12',
      separators: { element: '|', component: '>', segment: '\n' },
    });
    expect(resolved).toMatchObject({ separators: { element: '|', component: '>', segment: '\n' } });
  });

  it('REQ-ENV-005 does not mutate its inputs', () => {
    const tenant = { ...X12 };
    resolveEnvelopeSettings(tenant, null, { editype: 'x12', senderId: 'OTHER' });
    expect(tenant).toEqual(X12);
  });

  it('REQ-ENV-005 rejects layers of different editypes and no layers', () => {
    expect(() => resolveEnvelopeSettings(X12, EDIFACT, null)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
    expect(() => resolveEnvelopeSettings(null, undefined, null)).toThrow(
      expect.objectContaining({ code: 'CONFIG_INVALID' }),
    );
  });
});

/** Every optional UNB and UNG element REQ-ENV-002 names, set (Q-172, Q-173, Q-199). */
const EDIFACT_FULL = {
  ...EDIFACT,
  syntaxVersion: '4',
  sender: { id: '5412345000013', qualifier: '14', routing: 'REVROUTE01' },
  recipient: { id: '4012345000094', qualifier: '14', routing: 'ROUTE01' },
  recipientReferenceRef: 'secret://partners/acme/unb-s005',
  recipientReferenceQualifier: 'AA',
  processingPriority: 'A',
  acknowledgementRequest: true,
  agreementId: 'AGREEMENT-2026',
  groups: {
    sender: { id: 'SPUR' },
    recipient: { id: 'ACME', qualifier: 'ZZ' },
    applicationPasswordRef: 'secret://partners/acme/ung-0058',
  },
  repetitionSeparator: '^',
} as const;

describe('EDIFACT optional envelope elements', () => {
  it('REQ-ENV-002 REQ-DB-006 Q-173 existing profiles stay valid and every new field validates', () => {
    expect(completeEnvelopeSettingsSchema.parse(EDIFACT)).toEqual(EDIFACT);
    expect(completeEnvelopeSettingsSchema.parse(EDIFACT_FULL)).toEqual(EDIFACT_FULL);
    expect(envelopeProfileSettingsSchema.parse(EDIFACT_FULL)).toEqual(EDIFACT_FULL);
    for (const [key, value] of Object.entries(EDIFACT_FULL)) {
      expect(envelopeProfileSettingsSchema.parse({ editype: 'edifact', [key]: value })).toEqual({
        editype: 'edifact',
        [key]: value,
      });
    }
  });

  it.each([
    ['repetitionSeparator', '^^'],
    ['repetitionSeparator', ''],
    ['recipientReferenceQualifier', 'ABC'],
    ['processingPriority', 'AB'],
    ['processingPriority', '1'],
    ['acknowledgementRequest', '1'],
    ['agreementId', 'A'.repeat(36)],
    ['recipientReferenceRef', ''],
    ['sender', { id: 'X', routing: 'R'.repeat(15) }],
    ['recipient', { id: 'X', routing: '' }],
    ['groups', { sender: { id: 'S', routing: 'R' }, recipient: { id: 'R' } }],
  ])('REQ-ENV-002 Q-173 rejects %s %j', (key, value) => {
    expect(completeEnvelopeSettingsSchema.safeParse({ ...EDIFACT, [key]: value }).success).toBe(
      false,
    );
  });

  it('REQ-DB-006 Q-199 refuses password values and accepts the Ref keys', () => {
    for (const settings of [
      { ...EDIFACT, recipientPassword: 'hunter2' },
      { ...EDIFACT, groups: { ...EDIFACT.groups, applicationPassword: 'hunter2' } },
    ]) {
      expect(findSecretKeys(settings)).toHaveLength(1);
      for (const schema of [envelopeProfileSettingsSchema, completeEnvelopeSettingsSchema]) {
        const result = schema.safeParse(settings);
        expect(result.success).toBe(false);
        // Refused by the secret-key check, not as an unknown key of the strict schema.
        expect(result.error?.issues).toEqual([
          expect.objectContaining({
            code: 'custom',
            path: findSecretKeys(settings)[0],
            message: SECRET_MESSAGE,
          }),
        ]);
        expect(JSON.stringify(result.error?.issues)).not.toContain('hunter2');
      }
    }
    expect(findSecretKeys(EDIFACT_FULL)).toEqual([]);
    expect(
      envelopeProfileSettingsSchema.safeParse({
        editype: 'edifact',
        recipientReferenceRef: 'secret://a',
        groups: EDIFACT_FULL.groups,
      }).success,
    ).toBe(true);
  });

  it('REQ-ENV-005 Q-173 inherits each new field key by key', () => {
    /** A partner value for each new field, different from EDIFACT_FULL's. */
    const partner = {
      repetitionSeparator: '!',
      sender: { id: 'P', routing: 'PR' },
      recipient: { id: 'Q', routing: 'QR' },
      recipientReferenceRef: 'secret://partner',
      recipientReferenceQualifier: 'BB',
      processingPriority: 'Z',
      acknowledgementRequest: false,
      agreementId: 'PARTNER',
      groups: { sender: { id: 'P' }, recipient: { id: 'Q' }, applicationPasswordRef: 'secret://p' },
    } as const;
    const pick = (settings: object, key: string): unknown =>
      (settings as Record<string, unknown>)[key];
    for (const key of Object.keys(partner) as (keyof typeof partner)[]) {
      const value = EDIFACT_FULL[key];
      // From the tenant default, through layers that leave it out.
      expect(
        pick(
          resolveEnvelopeSettings({ ...EDIFACT, [key]: value }, { editype: 'edifact' }, null),
          key,
        ),
      ).toEqual(value);
      // From the editype default over the tenant default.
      expect(
        pick(
          resolveEnvelopeSettings(
            EDIFACT,
            { editype: 'edifact', [key]: value },
            {
              editype: 'edifact',
              testIndicator: true,
            },
          ),
          key,
        ),
      ).toEqual(value);
      // The partner override wins.
      expect(
        pick(
          resolveEnvelopeSettings(
            { ...EDIFACT, [key]: value },
            { editype: 'edifact', [key]: value },
            { editype: 'edifact', [key]: partner[key] },
          ),
          key,
        ),
      ).toEqual(partner[key]);
    }
    const resolved = resolveEnvelopeSettings(
      { ...EDIFACT, processingPriority: 'A', agreementId: 'TENANT' },
      { editype: 'edifact', agreementId: 'EDITYPE', acknowledgementRequest: true },
      { editype: 'edifact', processingPriority: 'B' },
    );
    expect(resolved).toMatchObject({
      processingPriority: 'B',
      agreementId: 'EDITYPE',
      acknowledgementRequest: true,
    });
    expect(completeEnvelopeSettingsSchema.safeParse(resolved).success).toBe(true);
  });
});

describe('wrap-around limits and functional ids (Q-274 points 2 and 3)', () => {
  const layer = (settings: object) => envelopeProfileSettingsSchema.safeParse(settings).success;
  const complete = (settings: object) => completeEnvelopeSettingsSchema.safeParse(settings).success;

  it('REQ-ENV-003 Q-274 AC1 controlNumberLimits parse as a layer and as complete settings', () => {
    const x12 = { ...X12, controlNumberLimits: { isa: 99999, st: 9999 } };
    const edifact = { ...EDIFACT, controlNumberLimits: { unh: 999999 } };
    expect(completeEnvelopeSettingsSchema.parse(x12)).toEqual(x12);
    expect(completeEnvelopeSettingsSchema.parse(edifact)).toEqual(edifact);
    expect(x12EnvelopeSettingsSchema.parse(x12)).toEqual(x12);
    expect(edifactEnvelopeSettingsSchema.parse(edifact)).toEqual(edifact);
    expect(layer({ editype: 'x12', controlNumberLimits: { isa: 99999, st: 9999 } })).toBe(true);
    expect(layer({ editype: 'edifact', controlNumberLimits: { unh: 999999 } })).toBe(true);
    expect(complete({ ...X12, controlNumberLimits: { isa: 999_999_999, gs: 1 } })).toBe(true);
    expect(complete({ ...EDIFACT, controlNumberLimits: { unb: 99_999_999_999_999 } })).toBe(true);
  });

  it.each([
    ['x12', 'isa', 0],
    ['x12', 'gs', -5],
    ['x12', 'st', 99.5],
    ['x12', 'st', 1_000_000_000],
    ['x12', 'isa', '9999'],
    ['edifact', 'unb', 0],
    ['edifact', 'unh', 1.5],
    ['edifact', 'unh', 100_000_000_000_000],
  ] as const)('REQ-ENV-003 Q-274 AC1 a %s %s limit of %j is refused', (editype, level, value) => {
    const base = editype === 'x12' ? X12 : EDIFACT;
    expect(complete({ ...base, controlNumberLimits: { [level]: value } })).toBe(false);
    expect(layer({ editype, controlNumberLimits: { [level]: value } })).toBe(false);
  });

  it('REQ-ENV-003 Q-274 AC1 an unknown level or one of the other standard is refused', () => {
    expect(complete({ ...X12, controlNumberLimits: { isa: 5, ge: 5 } })).toBe(false);
    expect(complete({ ...X12, controlNumberLimits: { unh: 5 } })).toBe(false);
    expect(layer({ editype: 'x12', controlNumberLimits: { unb: 5 } })).toBe(false);
    expect(complete({ ...EDIFACT, controlNumberLimits: { st: 5 } })).toBe(false);
    expect(layer({ editype: 'edifact', controlNumberLimits: { isa: 5 } })).toBe(false);
  });

  it('REQ-ENV-001 Q-274 Q-335 AC2 functionalIds for other transaction sets parse', () => {
    const x12 = { ...X12, functionalIds: { '855': 'PR', '860': 'PC' } };
    expect(completeEnvelopeSettingsSchema.parse(x12)).toEqual(x12);
    expect(layer({ editype: 'x12', functionalIds: { '855': 'PR', '860': 'PC' } })).toBe(true);
  });

  it.each([
    [{ '85': 'PR' }],
    [{ '8555': 'PR' }],
    [{ zz1: 'ZZ' }],
    [{ 'Z-1': 'ZZ' }],
    [{ ZZ: 'ZZ' }],
    [{ '855': 'pr' }],
    [{ '855': 'P' }],
    [{ '855': 'PRX' }],
    [{ '855': 'P-' }],
    [{ ZZ1: 'FA' }],
    [{ '850': 'PO' }],
    [{ '810': 'XX' }],
    [{ '856': 'SH' }],
    [{ '997': 'FA' }],
    [{ '855': 'PR', '999': 'FA' }],
  ])('REQ-ENV-001 Q-274 Q-335 AC2 functionalIds %j is refused', (ids) => {
    expect(complete({ ...X12, functionalIds: ids })).toBe(false);
    expect(layer({ editype: 'x12', functionalIds: ids })).toBe(false);
  });

  it('WP-909a AC1 REQ-ENV-001 Q-1181 Q-1193 an invented set id and a GS01 with a digit parse', () => {
    const ids = { ZZ1: 'ZZ', '855': 'P1' };
    const x12 = { ...X12, functionalIds: ids };
    expect(completeEnvelopeSettingsSchema.parse(x12)).toEqual(x12);
    expect(layer({ editype: 'x12', functionalIds: ids })).toBe(true);
  });

  it('WP-909a AC1 Q-1193 GS01 FA is refused and named in the issue', () => {
    const parsed = completeEnvelopeSettingsSchema.safeParse({
      ...X12,
      functionalIds: { ZZ1: 'FA' },
    });
    expect(parsed.error?.issues).toMatchObject([{ path: ['functionalIds', 'ZZ1'] }]);
  });

  it('WP-909a AC2 REQ-ENV-005 a layer without functionalIds inherits them; one with them replaces them', () => {
    const lower = { ...X12, functionalIds: { ZZ1: 'ZZ', '855': 'PR' } };
    expect(resolveEnvelopeSettings(lower, null, { editype: 'x12', senderId: 'OTHER' })).toEqual({
      ...lower,
      senderId: 'OTHER',
    });
    const replaced = resolveEnvelopeSettings(lower, null, {
      editype: 'x12',
      functionalIds: { ZZ1: 'Z9' },
    });
    expect(replaced).toEqual({ ...X12, functionalIds: { ZZ1: 'Z9' } });
    expect(complete(replaced)).toBe(true);
  });

  it('WP-909a AC3 REQ-ENV-001 x12FunctionalId: the profile entry, then the derived id, else undefined', () => {
    const ids = { ZZ1: 'ZZ', '855': 'PR' };
    expect(x12FunctionalId('ZZ1', ids)).toBe('ZZ');
    expect(x12FunctionalId('855', ids)).toBe('PR');
    expect(x12FunctionalId('850', ids)).toBe('PO');
    expect(x12FunctionalId('810', undefined)).toBe('IN');
    expect(x12FunctionalId('856', {})).toBe('SH');
    expect(x12FunctionalId('997', ids)).toBe('FA');
    expect(x12FunctionalId('999', ids)).toBe('FA');
    expect(x12FunctionalId('ZZ1', undefined)).toBeUndefined();
    expect(x12FunctionalId('860', ids)).toBeUndefined();
    expect(x12FunctionalId(undefined, ids)).toBeUndefined();
    expect(x12FunctionalId('toString', ids)).toBeUndefined();
  });

  it('REQ-ENV-001 Q-335 AC2 a derived key names its transaction set in the issue', () => {
    const parsed = completeEnvelopeSettingsSchema.safeParse({
      ...X12,
      functionalIds: { '850': 'PO' },
    });
    expect(parsed.error?.issues).toMatchObject([{ path: ['functionalIds', '850'] }]);
  });

  it('REQ-ENV-001 Q-274 AC2 an EDIFACT profile with functionalIds is refused', () => {
    expect(complete({ ...EDIFACT, functionalIds: { '855': 'PR' } })).toBe(false);
    expect(layer({ editype: 'edifact', functionalIds: { '855': 'PR' } })).toBe(false);
  });

  it('REQ-ENV-005 Q-335 AC3 a higher layer replaces controlNumberLimits and functionalIds whole', () => {
    const resolved = resolveEnvelopeSettings(
      null,
      {
        ...X12,
        controlNumberLimits: { isa: 99999, st: 9999 },
        functionalIds: { '855': 'PR', '860': 'PC' },
      },
      { editype: 'x12', controlNumberLimits: { gs: 500 }, functionalIds: { '861': 'RC' } },
    );
    expect(resolved).toEqual({
      ...X12,
      controlNumberLimits: { gs: 500 },
      functionalIds: { '861': 'RC' },
    });
    expect(complete(resolved)).toBe(true);
    const edifact = resolveEnvelopeSettings(
      { ...EDIFACT, controlNumberLimits: { unb: 10, unh: 20 } },
      null,
      { editype: 'edifact', controlNumberLimits: { unh: 30 } },
    );
    expect(edifact).toMatchObject({ controlNumberLimits: { unh: 30 } });
    expect(edifact).not.toHaveProperty('controlNumberLimits.unb');
  });
});

describe('IDoc envelope profile (WP-704, section 9 "Envelope data")', () => {
  const IDOC = {
    editype: 'idoc',
    sender: { port: 'SPURPORT', partnerType: 'LS', partnerNumber: 'SPUR' },
    receiver: { port: 'SAPDEMO', partnerType: 'LS', partnerNumber: 'DEMORCV' },
    messageType: 'ZDEMO',
    basicType: 'ZZDEMO01',
  } as const;

  it('REQ-ENV-005 AC4 idocProfileSchema accepts a complete profile with an optional extension', () => {
    expect(idocProfileSchema.parse(IDOC)).toEqual(IDOC);
    const withExtension = { ...IDOC, extension: 'ZEXT1', controlNumberLimits: { document: 999 } };
    expect(completeEnvelopeSettingsSchema.parse(withExtension)).toEqual(withExtension);
  });

  it('REQ-ENV-005 AC4 control record lengths are enforced and unknown keys refused', () => {
    const long = { ...IDOC, sender: { ...IDOC.sender, partnerNumber: 'X'.repeat(11) } };
    expect(idocProfileSchema.safeParse(long).success).toBe(false);
    expect(idocProfileSchema.safeParse({ ...IDOC, basicType: 'ZZDEMO012' }).success).toBe(false);
    expect(idocProfileSchema.safeParse({ ...IDOC, docnum: '1' }).success).toBe(false);
  });

  it('REQ-ENV-005 AC4 IDoc layers merge key by key, a partner side replaced whole', () => {
    const partner = envelopeProfileSettingsSchema.parse({
      editype: 'idoc',
      receiver: { port: 'P2', partnerType: 'KU', partnerNumber: 'BUYER' },
    });
    const merged = resolveEnvelopeSettings(IDOC, null, partner);
    expect(completeEnvelopeSettingsSchema.parse(merged)).toEqual({
      ...IDOC,
      receiver: { port: 'P2', partnerType: 'KU', partnerNumber: 'BUYER' },
    });
  });
});

describe('TRADACOMS envelope profile (WP-703, Q-741 point 3)', () => {
  const TRADACOMS = {
    editype: 'tradacoms',
    syntaxIdentifier: 'ANA',
    sender: { code: '5012345000017', name: 'SPUR' },
    receiver: { code: '5012345000024', name: 'DEMO BUYER' },
  } as const;

  it('REQ-ENV-005 WP-703 AC5 tradacomsProfileSchema accepts a complete profile with its options', () => {
    expect(tradacomsProfileSchema.parse(TRADACOMS)).toEqual(TRADACOMS);
    const full = {
      ...TRADACOMS,
      receiverReference: 'THEIRREF',
      applicationReference: 'WIDGET',
      priority: 'A',
      batches: true,
      controlNumberLimits: { transmission: 9999 },
    };
    expect(completeEnvelopeSettingsSchema.parse(full)).toEqual(full);
  });

  it('REQ-ENV-005 WP-703 AC7 each invalid field is refused at its path', () => {
    const pathOf = (value: unknown) =>
      completeEnvelopeSettingsSchema.safeParse(value).error?.issues.map((i) => i.path.join('.'));
    expect(pathOf({ ...TRADACOMS, receiver: { code: 'X'.repeat(15) } })).toEqual(['receiver.code']);
    expect(pathOf({ ...TRADACOMS, receiver: { name: 'DEMO' } })).toEqual(['receiver.code']);
    expect(pathOf({ ...TRADACOMS, sender: {} })).toEqual(['sender']);
    expect(pathOf({ ...TRADACOMS, syntaxIdentifier: 'ANAAA' })).toEqual(['syntaxIdentifier']);
    expect(pathOf({ ...TRADACOMS, priority: 'AB' })).toEqual(['priority']);
    expect(pathOf({ ...TRADACOMS, applicationReference: 'X'.repeat(15) })).toEqual([
      'applicationReference',
    ]);
    const over = { transmission: TRADACOMS_TRANSMISSION_MAX + 1 };
    expect(pathOf({ ...TRADACOMS, controlNumberLimits: over })).toEqual([
      'controlNumberLimits.transmission',
    ]);
    expect(pathOf({ ...TRADACOMS, senderReference: '1' })).toEqual(['']);
  });

  it('REQ-ENV-005 WP-703 AC5 a partner override replaces only the fields it sets', () => {
    const tenant = envelopeProfileSettingsSchema.parse({ ...TRADACOMS, applicationReference: 'A' });
    const editype = envelopeProfileSettingsSchema.parse({ editype: 'tradacoms', batches: true });
    const partner = envelopeProfileSettingsSchema.parse({
      editype: 'tradacoms',
      receiver: { code: '5099999000001' },
    });
    expect(resolveEnvelopeSettings(tenant, editype, partner)).toEqual({
      ...TRADACOMS,
      applicationReference: 'A',
      batches: true,
      receiver: { code: '5099999000001' },
    });
  });
});

describe('TRADACOMS file roles (WP-703b, Q-895)', () => {
  const TRADACOMS = {
    editype: 'tradacoms',
    syntaxIdentifier: 'ANA',
    sender: { code: '5012345000017' },
    receiver: { code: '5012345000024' },
  } as const;
  const pathOf = (value: unknown) =>
    completeEnvelopeSettingsSchema.safeParse(value).error?.issues.map((i) => i.path.join('.'));

  it('REQ-ENV-005 WP-703b AC12 a profile names the header and trailer message types', () => {
    const file = { header: 'WIDHDR_1', trailers: ['WIDVAT_1', 'WIDTLR_1'] };
    expect(tradacomsProfileSchema.parse({ ...TRADACOMS, file })).toEqual({ ...TRADACOMS, file });
    expect(tradacomsProfileSchema.parse({ ...TRADACOMS, file: {} }).file).toEqual({});
  });

  it('REQ-CON-003 WP-703b AC12 a repeated trailer, a trailer equal to the header or a malformed type is refused at its path', () => {
    const file = (f: unknown) => pathOf({ ...TRADACOMS, file: f });
    expect(file({ trailers: ['WIDTLR_1', 'WIDTLR_1'] })).toEqual(['file.trailers.1']);
    expect(file({ header: 'WIDHDR_1', trailers: ['WIDHDR_1'] })).toEqual(['file.trailers.0']);
    expect(file({ header: 'WIDHDR' })).toEqual(['file.header']);
    expect(file({ header: 'WIDGETS_1' })).toEqual(['file.header']);
    expect(file({ trailers: ['WIDTLR_12'] })).toEqual(['file.trailers.0']);
    expect(file({ header: 'WIDHDR_1', extra: true })).toEqual(['file']);
  });

  it('REQ-ENV-005 WP-703b AC12 a partner override that sets file replaces the tenant default file whole', () => {
    const tenant = envelopeProfileSettingsSchema.parse({
      ...TRADACOMS,
      file: { header: 'WIDHDR_1', trailers: ['WIDTLR_1'] },
    });
    const partner = envelopeProfileSettingsSchema.parse({
      editype: 'tradacoms',
      file: { trailers: ['WIDVAT_1'] },
    });
    expect(resolveEnvelopeSettings(tenant, null, partner)).toEqual({
      ...TRADACOMS,
      file: { trailers: ['WIDVAT_1'] },
    });
  });
});
