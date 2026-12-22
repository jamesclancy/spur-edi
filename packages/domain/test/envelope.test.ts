import { describe, expect, it } from 'vitest';
import {
  completeEnvelopeSettingsSchema,
  edifactEnvelopeSettingsSchema,
  envelopeProfileSettingsSchema,
  resolveEnvelopeSettings,
  x12EnvelopeSettingsSchema,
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
