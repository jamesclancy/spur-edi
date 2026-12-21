import { describe, expect, it } from 'vitest';
import {
  completeEnvelopeSettingsSchema,
  edifactEnvelopeSettingsSchema,
  envelopeProfileSettingsSchema,
  resolveEnvelopeSettings,
  x12EnvelopeSettingsSchema,
} from '../src/config/envelope.ts';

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
