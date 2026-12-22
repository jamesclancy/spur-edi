import type { FormUserError, JsonSchema } from '@spur/ui';

// Form schemas the config screens build around generated settings schemas (REQ-WEB-009), and
// the mapping from mutation `UserError` paths to form fields (REQ-API-004).

/**
 * `UserError.field` paths start at the mutation argument (`["input", "settings", "host"]`);
 * the forms start inside it. A leading argument name is dropped.
 */
export function formErrors(errors: readonly FormUserError[], argument = 'input'): FormUserError[] {
  return errors.map((e) => ({
    ...e,
    field: e.field?.[0] === argument ? e.field.slice(1) : (e.field ?? null),
  }));
}

/** Section 13 `ChannelInput` around one type's settings schema; type and direction are fixed. */
export function channelFormSchema(settings: JsonSchema, direction: 'IN' | 'OUT'): JsonSchema {
  const text = (title: string, description?: string): JsonSchema => ({
    type: 'string',
    minLength: 1,
    title,
    description,
  });
  const schedule: Record<string, JsonSchema> =
    direction === 'IN'
      ? {
          scheduleCron: text('Schedule (cron)', 'Poll schedule, for example */5 * * * *'),
          timezone: text('Time zone', 'IANA time zone of the schedule, for example Europe/Berlin'),
        }
      : { filenameTemplate: text('Filename template', 'For example {partner}-{controlRef}.edi') };
  return {
    type: 'object',
    properties: {
      code: { ...text('Code'), maxLength: 64 },
      name: { ...text('Name'), maxLength: 200 },
      active: {
        type: 'boolean',
        default: true,
        title: 'Active',
        description: 'Inactive channels are left out of the configuration (Q-074).',
      },
      settings: { ...settings, title: 'Settings' },
      ...schedule,
      archive: { type: 'boolean', default: false, title: 'Archive' },
    },
    required: ['code', 'name', 'settings'],
  };
}

export interface StoredChannel {
  code: string;
  name: string;
  active: boolean;
  archive: boolean;
  settings: unknown;
  scheduleCron: string | null;
  timezone: string | null;
  filenameTemplate: string | null;
}

/** A stored channel as values for `channelFormSchema`; nulls become absent. */
export function channelFormValues(channel: StoredChannel): Record<string, unknown> {
  const { code, name, active, archive, settings, scheduleCron, timezone, filenameTemplate } =
    channel;
  const values: Record<string, unknown> = { code, name, active, archive, settings };
  for (const [key, value] of Object.entries({ scheduleCron, timezone, filenameTemplate })) {
    if (value !== null) values[key] = value;
  }
  return values;
}
