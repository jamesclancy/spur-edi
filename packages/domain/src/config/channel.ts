import { z } from 'zod';
import { SpurError } from '../errors.ts';
import { jsonObjectSchema } from './json.ts';
import { withoutSecretKeys } from './secrets.ts';

/** Channel `type` column: a short lower-case identifier such as `sftp` or `s3`. */
export const channelTypeSchema = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/**
 * `channel.settings` base schema: any JSON object without secret-named keys
 * (REQ-DB-004, REQ-DB-006). Per-type schemas live in packages/channels (Q-009).
 */
export const channelSettingsBaseSchema = withoutSecretKeys(jsonObjectSchema);
export type ChannelSettings = z.infer<typeof channelSettingsBaseSchema>;

export interface ChannelSettingsRegistry {
  /** Registers the settings schema of one channel type; a type registers once. */
  register(type: string, schema: z.ZodType<Record<string, unknown>>): void;
  /** The registered schema of a type, with the secret-key check applied. */
  get(type: string): z.ZodType<Record<string, unknown>> | undefined;
  types(): string[];
  /**
   * Validates settings for a channel type: always the base schema, then the
   * type's registered schema when there is one. Throws CONFIG_INVALID.
   */
  parse(type: string, settings: unknown): Record<string, unknown>;
}

/** Registry that packages/channels (WP-401) fills with per-type settings schemas. */
export function createChannelSettingsRegistry(): ChannelSettingsRegistry {
  const schemas = new Map<string, z.ZodType<Record<string, unknown>>>();
  const fail = (message: string, error: z.ZodError, type: string): never => {
    throw new SpurError('CONFIG_INVALID', message, {
      details: { type, issues: z.treeifyError(error) },
    });
  };
  return {
    register(type, schema) {
      if (!channelTypeSchema.safeParse(type).success) {
        throw new SpurError('CONFIG_INVALID', 'Invalid channel type', { details: { type } });
      }
      if (schemas.has(type)) {
        throw new SpurError('CONFLICT', 'Channel type already registered', { details: { type } });
      }
      schemas.set(type, withoutSecretKeys(schema));
    },
    get: (type) => schemas.get(type),
    types: () => [...schemas.keys()].sort(),
    parse(type, settings) {
      const typeResult = channelTypeSchema.safeParse(type);
      if (!typeResult.success) fail('Invalid channel type', typeResult.error, type);
      const base = channelSettingsBaseSchema.safeParse(settings);
      if (!base.success) return fail('Invalid channel settings', base.error, type);
      const schema = schemas.get(type);
      if (schema === undefined) return base.data;
      const typed = schema.safeParse(base.data);
      if (!typed.success) return fail('Invalid channel settings', typed.error, type);
      return typed.data;
    },
  };
}
