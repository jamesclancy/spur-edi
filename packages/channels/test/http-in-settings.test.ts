import { TestClock } from '@spur/adapters-local';
import { createChannelSettingsRegistry, SpurError } from '@spur/domain';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { COMMON_INBOUND_DEFAULTS } from '../src/common-settings.ts';
import { registerHttpChannels } from '../src/http-channels.ts';
import { HTTP_IN_TYPE, httpInSettingsSchema } from '../src/http-in/settings.ts';
import { createChannelRegistry } from '../src/registry.ts';

// WP-405b: `http-in` takes the two duplicate settings of the common inbound fields (Q-269 point 4).

function registries() {
  const settings = createChannelSettingsRegistry();
  const registry = createChannelRegistry(settings);
  registerHttpChannels(registry, {
    clock: new TestClock(),
    destinations: { enforce: false, allowedNetworks: [] },
  });
  return { settings, registry };
}

function parseError(settings: Record<string, unknown>): SpurError {
  try {
    registries().settings.parse(HTTP_IN_TYPE, settings);
  } catch (error) {
    if (error instanceof SpurError) return error;
    throw error;
  }
  throw new Error('expected a SpurError');
}

describe('http-in duplicate settings', () => {
  it.each(['skip', 'error', 'allow'] as const)(
    'REQ-CH-003 Q-269 AC1 accepts duplicatePolicy %s',
    (duplicatePolicy) => {
      const parsed = registries().settings.parse(HTTP_IN_TYPE, { auth: 'apiKey', duplicatePolicy });
      expect(parsed).toMatchObject({ duplicatePolicy });
    },
  );

  it.each([1, 30, 365])('REQ-CH-003 Q-269 AC1 accepts duplicateWindowDays %i', (days) => {
    const parsed = httpInSettingsSchema.parse({ auth: 'hmac', duplicateWindowDays: days });
    expect(parsed.duplicateWindowDays).toBe(days);
  });

  it('REQ-CH-003 Q-269 AC1 with neither set the settings parse to error and 30 days', () => {
    expect(httpInSettingsSchema.parse({ auth: 'apiKey' })).toMatchObject({
      duplicatePolicy: 'error',
      duplicateWindowDays: 30,
    });
    expect(COMMON_INBOUND_DEFAULTS).toMatchObject({
      duplicatePolicy: 'error',
      duplicateWindowDays: 30,
    });
  });

  it.each([
    ['duplicatePolicy', 'ignore'],
    ['duplicateWindowDays', 0],
    ['duplicateWindowDays', 366],
    ['duplicateWindowDays', 1.5],
  ])('REQ-CON-003 Q-269 AC1 rejects %s %s with CONFIG_INVALID naming the field', (key, value) => {
    const error = parseError({ auth: 'apiKey', [key]: value });
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(error.details)).toContain(key);
  });

  it.each([
    ['extra', 1],
    ['minAgeSeconds', 0],
    ['postAction', 'leave'],
    ['maxFilesPerPoll', 10],
  ])('REQ-CH-008 Q-269 AC2 still rejects %s, an unknown or polling field', (key, value) => {
    const error = parseError({ auth: 'apiKey', [key]: value });
    expect(error.code).toBe('CONFIG_INVALID');
    expect(JSON.stringify(error.details)).toContain(key);
  });

  it('REQ-WEB-009 Q-269 AC5 the form schema of http-in has both fields with enum, bounds and defaults', () => {
    // The same conversion apps/web/src/lib/form-schemas.ts applies to every registered type.
    const schema = registries().registry.get(HTTP_IN_TYPE, 'in').settings;
    const json = z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as {
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    expect(json.properties.duplicatePolicy).toMatchObject({
      enum: ['skip', 'error', 'allow'],
      default: 'error',
    });
    expect(json.properties.duplicateWindowDays).toMatchObject({
      type: 'integer',
      exclusiveMinimum: 0,
      maximum: 365,
      default: 30,
    });
    expect(json.required ?? []).not.toContain('duplicatePolicy');
    expect(json.required ?? []).not.toContain('duplicateWindowDays');
    for (const polling of ['minAgeSeconds', 'postAction', 'maxFilesPerPoll', 'include']) {
      expect(json.properties).not.toHaveProperty(polling);
    }
  });
});
