import { describe, expect, it } from 'vitest';
import {
  completeEnvelopeSettingsSchema,
  EDIFACT_ENGINE_OWNED_ADDRESSES,
  EDIFACT_OVERRIDABLE_ADDRESSES,
  edifactEnvelopeSettingsSchema,
  envelopeProfileSettingsSchema,
  resolveEnvelopeSettings,
  X12_ENGINE_OWNED_ADDRESSES,
  X12_OVERRIDABLE_ADDRESSES,
  x12EnvelopeSettingsSchema,
} from '../src/config/envelope.ts';
import { hookReferenceSchema } from '../src/config/hooks.ts';
import { JSONB_COLUMN_SCHEMAS } from '../src/config/index.ts';
import { routeSettingsSchema } from '../src/config/route.ts';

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
  testIndicator: false,
} as const;

const messages = (result: { success: boolean; error?: { issues: { message: string }[] } }) =>
  result.error?.issues.map((i) => i.message) ?? [];

describe('hook references (AC1)', () => {
  it('REQ-DB-004 Q-385 hookReferenceSchema accepts a mapping code', () => {
    expect(hookReferenceSchema.parse({ mapping: 'ORD_NAME' })).toEqual({ mapping: 'ORD_NAME' });
  });

  it.each([
    ['a missing code', {}],
    ['an empty code', { mapping: '' }],
    ['a blank code', { mapping: '   ' }],
    ['a code over 100 characters', { mapping: 'X'.repeat(101) }],
    ['a code that is not a string', { mapping: 7 }],
    ['an extra key', { mapping: 'ORD_NAME', version: 2 }],
    ['a secret-named key', { mapping: 'ORD_NAME', apiToken: 'x' }],
  ])('REQ-DB-004 REQ-DB-006 Q-385 hookReferenceSchema refuses %s', (_name, value) => {
    expect(hookReferenceSchema.safeParse(value).success).toBe(false);
  });
});

describe('route.settings outboundLegFilters (AC3)', () => {
  const filter = { outboundLegFilters: [{ seq: 2, hook: { mapping: 'ONLY_EU' } }] };

  it('CR-030 Q-386 route.settings accepts filter hooks keyed by leg seq', () => {
    expect(routeSettingsSchema.parse(filter)).toEqual(filter);
    expect(JSONB_COLUMN_SCHEMAS['route.settings'].parse(filter)).toEqual(filter);
    expect(routeSettingsSchema.parse({})).toEqual({});
    expect(
      routeSettingsSchema.parse({
        outboundLegFilters: [
          { seq: 1, hook: { mapping: 'A' } },
          { seq: 3, hook: { mapping: 'A' } },
        ],
      }).outboundLegFilters,
    ).toHaveLength(2);
  });

  it('CR-030 Q-386 a repeated seq is refused', () => {
    const result = routeSettingsSchema.safeParse({
      outboundLegFilters: [
        { seq: 2, hook: { mapping: 'A' } },
        { seq: 2, hook: { mapping: 'B' } },
      ],
    });
    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['outboundLegFilters', 1, 'seq']);
  });

  it.each([
    ['a seq of 0', { outboundLegFilters: [{ seq: 0, hook: { mapping: 'A' } }] }],
    ['a fractional seq', { outboundLegFilters: [{ seq: 1.5, hook: { mapping: 'A' } }] }],
    ['a missing hook', { outboundLegFilters: [{ seq: 2 }] }],
    ['a malformed hook', { outboundLegFilters: [{ seq: 2, hook: { mapping: '' } }] }],
    [
      'an extra key in a filter',
      { outboundLegFilters: [{ seq: 2, hook: { mapping: 'A' }, x: 1 }] },
    ],
    ['any other key', { ...filter, other: 1 }],
  ])('CR-030 Q-386 route.settings refuses %s', (_name, value) => {
    expect(routeSettingsSchema.safeParse(value).success).toBe(false);
  });
});

describe('envelope override hook settings (AC4)', () => {
  it('CR-030 Q-387 an X12 layer with overridableFields and an overrideHook parses', () => {
    const layer = {
      editype: 'x12',
      overrideHook: { mapping: 'ENV_OVERRIDE' },
      overridableFields: ['ISA06', 'GS02'],
    };
    expect(envelopeProfileSettingsSchema.parse(layer)).toEqual(layer);
  });

  it.each(['ISA13', 'GS04', 'IEA01', 'SE01'])(
    'CR-030 Q-387 %s is engine-owned and cannot be listed',
    (address) => {
      const result = envelopeProfileSettingsSchema.safeParse({
        editype: 'x12',
        overridableFields: ['ISA06', address],
      });
      expect(result.success).toBe(false);
      expect(messages(result)).toEqual([`${address} is engine-owned and cannot be overridden`]);
      expect(result.error?.issues[0]?.path).toEqual(['overridableFields', 1]);
    },
  );

  it.each(['ISA15', 'GS01', 'XYZ01', 'UNB.S002.0004'])(
    'CR-030 Q-387 X12 %s is not listable',
    (address) => {
      const result = envelopeProfileSettingsSchema.safeParse({
        editype: 'x12',
        overridableFields: [address],
      });
      expect(messages(result)).toEqual([
        `${address} is not an address a profile may list for an override hook`,
      ]);
    },
  );

  it('CR-030 Q-387 an EDIFACT layer with UNB.S002.0004 and an overrideHook parses', () => {
    const layer = {
      editype: 'edifact',
      overrideHook: { mapping: 'ENV_OVERRIDE' },
      overridableFields: ['UNB.S002.0004'],
    };
    expect(envelopeProfileSettingsSchema.parse(layer)).toEqual(layer);
  });

  it.each(['UNB.0020', 'UNB.S004.0017'])(
    'CR-030 Q-387 EDIFACT %s is engine-owned and cannot be listed',
    (address) => {
      const result = envelopeProfileSettingsSchema.safeParse({
        editype: 'edifact',
        overridableFields: [address],
      });
      expect(messages(result)).toEqual([`${address} is engine-owned and cannot be overridden`]);
    },
  );

  it.each(['UNB.S005.0022', 'ISA06'])('CR-030 Q-387 EDIFACT %s is not listable', (address) => {
    const result = envelopeProfileSettingsSchema.safeParse({
      editype: 'edifact',
      overridableFields: [address],
    });
    expect(messages(result)).toEqual([
      `${address} is not an address a profile may list for an override hook`,
    ]);
  });

  it('CR-030 Q-387 a repeated address and a malformed hook are refused', () => {
    expect(
      envelopeProfileSettingsSchema.safeParse({
        editype: 'x12',
        overridableFields: ['ISA06', 'ISA06'],
      }).success,
    ).toBe(false);
    expect(
      envelopeProfileSettingsSchema.safeParse({ editype: 'x12', overrideHook: { mapping: '' } })
        .success,
    ).toBe(false);
  });

  it('CR-030 Q-387 every listable address maps to a settings field of its editype', () => {
    const fieldsOf = (shape: Record<string, unknown>) => new Set(Object.keys(shape));
    const x12 = fieldsOf(x12EnvelopeSettingsSchema.shape);
    for (const field of Object.values(X12_OVERRIDABLE_ADDRESSES)) expect(x12.has(field)).toBe(true);
    const edifact = fieldsOf(edifactEnvelopeSettingsSchema.shape);
    for (const field of Object.values(EDIFACT_OVERRIDABLE_ADDRESSES)) {
      expect(edifact.has(field.split('.')[0] ?? '')).toBe(true);
    }
    // The two lists never overlap.
    for (const address of X12_ENGINE_OWNED_ADDRESSES) {
      expect(Object.hasOwn(X12_OVERRIDABLE_ADDRESSES, address)).toBe(false);
    }
    for (const address of EDIFACT_ENGINE_OWNED_ADDRESSES) {
      expect(Object.hasOwn(EDIFACT_OVERRIDABLE_ADDRESSES, address)).toBe(false);
    }
  });
});

describe('override hook settings and the layer rule (AC5, AC6)', () => {
  it('REQ-ENV-005 a partner list of overridableFields replaces the editype default whole', () => {
    const editypeDefault = envelopeProfileSettingsSchema.parse({
      editype: 'x12',
      overrideHook: { mapping: 'DEFAULT_HOOK' },
      overridableFields: ['ISA06', 'ISA08'],
    });
    const partner = envelopeProfileSettingsSchema.parse({
      editype: 'x12',
      overridableFields: ['GS02'],
    });
    const merged = resolveEnvelopeSettings(null, editypeDefault, partner);
    expect(merged).toMatchObject({
      overridableFields: ['GS02'],
      overrideHook: { mapping: 'DEFAULT_HOOK' },
    });
    const inherited = resolveEnvelopeSettings(null, editypeDefault, {
      editype: 'x12',
      senderId: 'P',
    });
    expect(inherited).toMatchObject({ overridableFields: ['ISA06', 'ISA08'], senderId: 'P' });
  });

  it('REQ-ENV-001 REQ-ENV-002 complete settings with the new fields still parse', () => {
    const x12 = {
      ...X12,
      overrideHook: { mapping: 'H3' },
      overridableFields: Object.keys(X12_OVERRIDABLE_ADDRESSES),
    };
    expect(completeEnvelopeSettingsSchema.parse(x12)).toEqual(x12);
    const edifact = {
      ...EDIFACT,
      overrideHook: { mapping: 'H3' },
      overridableFields: Object.keys(EDIFACT_OVERRIDABLE_ADDRESSES),
    };
    expect(completeEnvelopeSettingsSchema.parse(edifact)).toEqual(edifact);
    // Without them, as before.
    expect(completeEnvelopeSettingsSchema.parse(X12)).toEqual(X12);
  });
});
