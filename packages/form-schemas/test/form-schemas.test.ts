import { envelopeProfileSettingsSchema, partnerAttributesSchema } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { buildFormSchemas, partnerFormZod, toFormJsonSchema } from '../src/index.ts';

// Moved from apps/web/test/config-forms.test.ts with the conversion (WP-903).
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

  it('WP-909a AC8 REQ-WEB-009 the X12 profile form shows functionalIds, keyed by any set id', () => {
    const out = buildFormSchemas(
      { types: () => [], get: () => ({ settings: z.object({}) }), secretFields: () => [] },
      { envelopeProfileSettings: envelopeProfileSettingsSchema, partnerAttributes: z.object({}) },
    );
    const field = out.envelope.X12?.properties?.functionalIds;
    expect(field?.description).toContain('ZZ1');
    expect(field?.propertyNames).toMatchObject({ pattern: '^[A-Z0-9]{3}$' });
    expect(field?.additionalProperties).toMatchObject({ pattern: '^[A-Z0-9]{2}$' });
  });

  it('REQ-WEB-009 the partner form requires code and name', () => {
    expect(partnerFormZod(z.object({})).safeParse({ code: 'A' }).success).toBe(false);
  });
});

describe('REQ-WEB-009 schema-only channel registry', () => {
  it('REQ-WEB-009 registers every channel type packages/channels provides, both directions', async () => {
    const { createFormRegistry } = await import('../src/registry.ts');
    const registry = createFormRegistry();
    const types = registry.types();
    expect(types.map((t) => t.type)).toEqual([...types.map((t) => t.type)].sort());
    expect(types.length).toBeGreaterThanOrEqual(10);
    expect(types.find((t) => t.type === 'sftp')?.directions).toEqual(['in', 'out']);
    expect(registry.secretFields('sftp').map((f) => f.name)).toContain('password');
  });

  it('REQ-WEB-009 the adapters runtime dependencies are inert stand-ins that refuse to run', async () => {
    const { createFormRegistry } = await import('../src/registry.ts');
    const s3 = createFormRegistry().get('s3', 'out');
    const settings = { bucket: 'b', region: 'eu-west-1', forcePathStyle: false, keyPrefix: '' };
    await expect(
      s3.test({ ...settings, rename: false }, { accessKeyId: 'a', secretAccessKey: 'b' }),
    ).rejects.toThrow('Form schema registry adapters never run');
  });
});
