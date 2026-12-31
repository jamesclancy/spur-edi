import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { channelFormSchema, channelFormValues, formErrors } from '../src/lib/config-forms';
import { toFormJsonSchema } from '../src/lib/form-schemas';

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
