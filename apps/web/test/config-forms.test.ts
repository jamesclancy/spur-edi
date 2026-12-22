import { partnerAttributesSchema } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { channelFormSchema, channelFormValues, formErrors } from '../src/lib/config-forms';
import { buildFormSchemas, partnerFormZod, toFormJsonSchema } from '../src/lib/form-schemas';

describe('REQ-API-004 UserError paths for forms', () => {
  it('REQ-API-004 drops the mutation argument from the path', () => {
    const errors = [
      { field: ['input', 'settings', 'host'], code: 'CONFIG_INVALID', message: 'bad' },
      { field: null, code: 'CONFLICT', message: 'taken' },
      { field: ['other'], code: 'X', message: 'y' },
    ];
    expect(formErrors(errors).map((e) => e.field)).toEqual([['settings', 'host'], null, ['other']]);
    expect(
      formErrors([{ field: ['secret', 'password'], code: 'X', message: 'm' }], 'secret')[0]?.field,
    ).toEqual(['password']);
  });
});

describe('REQ-WEB-009 channel form schema', () => {
  const settings = toFormJsonSchema(z.strictObject({ host: z.string() }));

  it('REQ-WEB-009 wraps the settings schema in ChannelInput fields by direction', () => {
    const inbound = channelFormSchema(settings, 'IN');
    expect(Object.keys(inbound.properties ?? {})).toEqual([
      'code',
      'name',
      'active',
      'settings',
      'scheduleCron',
      'timezone',
      'archive',
    ]);
    expect(inbound.properties?.settings?.properties?.host).toEqual({ type: 'string' });
    expect(Object.keys(channelFormSchema(settings, 'OUT').properties ?? {})).toContain(
      'filenameTemplate',
    );
  });

  it('REQ-WEB-009 stored channels become form values without nulls', () => {
    expect(
      channelFormValues({
        code: 'C',
        name: 'N',
        active: true,
        archive: false,
        settings: { host: 'h' },
        scheduleCron: null,
        timezone: 'UTC',
        filenameTemplate: null,
      }),
    ).toEqual({
      code: 'C',
      name: 'N',
      active: true,
      archive: false,
      settings: { host: 'h' },
      timezone: 'UTC',
    });
  });
});

describe('REQ-WEB-009 build-time schema conversion', () => {
  it('REQ-WEB-009 converts registry types, envelope variants and the partner form', () => {
    const registry = {
      types: () => [{ type: 'demo', directions: ['in', 'out'] as ('in' | 'out')[] }],
      get: () => ({ settings: z.strictObject({ n: z.number().default(1) }) }),
      secretFields: () => [{ name: 'token', required: true }],
    };
    const envelope = z.discriminatedUnion('editype', [
      z.object({ editype: z.literal('x12'), a: z.string().optional() }),
      z.object({ editype: z.literal('edifact') }),
    ]);
    const out = buildFormSchemas(registry, {
      envelopeProfileSettings: envelope,
      partnerAttributes: partnerAttributesSchema,
    });
    expect(out.channels.map((c) => c.direction)).toEqual(['IN', 'OUT']);
    expect(out.channels[0]?.settings).not.toHaveProperty('$schema');
    expect(out.channels[0]?.settings.properties?.n?.default).toBe(1);
    expect(out.channels[0]?.secretFields).toEqual([{ name: 'token', required: true }]);
    expect(Object.keys(out.envelope)).toEqual(['X12', 'EDIFACT']);
    expect(out.partner.properties?.identifiers?.type).toBe('array');
    const single = buildFormSchemas(registry, {
      envelopeProfileSettings: z.object({ editype: z.literal('x12') }),
      partnerAttributes: z.object({}),
    });
    expect(Object.keys(single.envelope)).toEqual(['X12']);
  });

  it('REQ-WEB-009 a check piped from unknown before the settings union keeps its fields', () => {
    const union = z.discriminatedUnion('editype', [
      z.object({ editype: z.literal('x12'), a: z.string().optional() }),
      z.object({ editype: z.literal('edifact'), b: z.number().optional() }),
    ]);
    const registry = {
      types: () => [],
      get: () => ({ settings: z.object({}) }),
      secretFields: () => [],
    };
    const out = buildFormSchemas(registry, {
      envelopeProfileSettings: z
        .unknown()
        .superRefine(() => undefined)
        .pipe(union),
      partnerAttributes: z.object({}),
    });
    expect(Object.keys(out.envelope)).toEqual(['X12', 'EDIFACT']);
    expect(out.envelope.EDIFACT?.properties?.b).toEqual({ type: 'number' });
    expect(toFormJsonSchema(z.string().pipe(z.string().min(2)))).toEqual({ type: 'string' });
  });

  it('REQ-WEB-009 the partner form requires code and name', () => {
    expect(partnerFormZod(z.object({})).safeParse({ code: 'A' }).success).toBe(false);
  });
});
