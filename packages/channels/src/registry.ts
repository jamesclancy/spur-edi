import {
  type ChannelSettingsRegistry,
  channelSettingsBaseSchema,
  SpurError,
  withoutSecretKeys,
} from '@spur/domain';
import { z } from 'zod';
import type {
  AnyChannelAdapter,
  AnyInboundAdapter,
  AnyOutboundAdapter,
  ChannelDirection,
  SecretField,
} from './types.ts';

/** Channel types by direction, filled at start-up by each adapter package (REQ-SCR-013). */
export interface ChannelRegistry {
  registerInbound(adapter: AnyInboundAdapter): void;
  registerOutbound(adapter: AnyOutboundAdapter): void;
  inbound(type: string): AnyInboundAdapter | undefined;
  outbound(type: string): AnyOutboundAdapter | undefined;
  /** The adapter for a type and direction; NOT_FOUND when none is registered. */
  get(type: string, direction: 'in'): AnyInboundAdapter;
  get(type: string, direction: 'out'): AnyOutboundAdapter;
  get(type: string, direction: ChannelDirection): AnyChannelAdapter;
  /** Registered types with their directions, sorted by type. */
  types(): { type: string; directions: ChannelDirection[] }[];
  /** Secret fields of a type over both directions; a field is required if either requires it. */
  secretFields(type: string): SecretField[];
  /** Validates settings against the base schema and the type's schema for one direction. */
  parseSettings(
    type: string,
    direction: ChannelDirection,
    settings: unknown,
  ): Record<string, unknown>;
}

const isStrictObject = (schema: unknown): boolean =>
  schema instanceof z.ZodObject && schema._zod.def.catchall?._zod.def.type === 'never';

const SECRET_FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

function checkAdapter(adapter: AnyChannelAdapter): void {
  if (!isStrictObject(adapter.settings)) {
    throw new SpurError('CONFIG_INVALID', 'Channel settings schema must be a strict Zod object', {
      details: { type: adapter.type },
    });
  }
  const names = new Set<string>();
  for (const field of adapter.secretFields) {
    if (!SECRET_FIELD_NAME.test(field.name) || names.has(field.name)) {
      throw new SpurError('CONFIG_INVALID', 'Invalid or repeated secret field name', {
        details: { type: adapter.type, field: field.name },
      });
    }
    names.add(field.name);
  }
}

/**
 * Creates the channel registry. Registering an adapter also registers its type's settings
 * schema with the domain registry (Q-009), so the database write helper validates against it.
 * The domain registry holds one schema per type; when a type has both directions, that schema
 * accepts settings valid for either direction.
 */
export function createChannelRegistry(settingsRegistry: ChannelSettingsRegistry): ChannelRegistry {
  const inbound = new Map<string, AnyInboundAdapter>();
  const outbound = new Map<string, AnyOutboundAdapter>();

  const schemaFor = (type: string, direction: ChannelDirection) =>
    (direction === 'in' ? inbound : outbound).get(type)?.settings;

  // Resolved at parse time, so a second direction registered later is included.
  const domainSchema = (type: string): z.ZodType<Record<string, unknown>> =>
    z.lazy(() => {
      const schemas = [schemaFor(type, 'in'), schemaFor(type, 'out')].filter(
        (s) => s !== undefined,
      );
      const [first, second] = schemas;
      if (first === undefined) return z.never();
      return second === undefined ? first : z.union([first, second]);
    }) as z.ZodType<Record<string, unknown>>;

  const register = (
    adapter: AnyChannelAdapter,
    direction: ChannelDirection,
    map: Map<string, AnyChannelAdapter>,
  ): void => {
    checkAdapter(adapter);
    if (map.has(adapter.type)) {
      throw new SpurError('CONFLICT', 'Channel type already registered for this direction', {
        details: { type: adapter.type, direction },
      });
    }
    const other = direction === 'in' ? outbound : inbound;
    if (!other.has(adapter.type))
      settingsRegistry.register(adapter.type, domainSchema(adapter.type));
    map.set(adapter.type, adapter);
  };

  function get(type: string, direction: ChannelDirection): AnyChannelAdapter {
    const adapter = (direction === 'in' ? inbound : outbound).get(type);
    if (adapter === undefined) {
      throw new SpurError('NOT_FOUND', 'No channel adapter for this type and direction', {
        details: { type, direction },
      });
    }
    return adapter;
  }

  return {
    registerInbound: (adapter) => register(adapter, 'in', inbound),
    registerOutbound: (adapter) => register(adapter, 'out', outbound),
    inbound: (type) => inbound.get(type),
    outbound: (type) => outbound.get(type),
    get: get as ChannelRegistry['get'],
    types() {
      const all = new Set([...inbound.keys(), ...outbound.keys()]);
      return [...all].sort().map((type) => ({
        type,
        directions: (['in', 'out'] as const).filter((d) =>
          (d === 'in' ? inbound : outbound).has(type),
        ),
      }));
    },
    secretFields(type) {
      const fields = new Map<string, SecretField>();
      for (const adapter of [inbound.get(type), outbound.get(type)]) {
        for (const field of adapter?.secretFields ?? []) {
          const seen = fields.get(field.name);
          fields.set(field.name, {
            ...seen,
            ...field,
            required: field.required || !!seen?.required,
          });
        }
      }
      return [...fields.values()];
    },
    parseSettings(type, direction, settings) {
      const schema = withoutSecretKeys(get(type, direction).settings);
      const base = channelSettingsBaseSchema.safeParse(settings);
      const typed = base.success ? schema.safeParse(base.data) : base;
      if (!typed.success) {
        throw new SpurError('CONFIG_INVALID', 'Invalid channel settings', {
          details: { type, direction, issues: z.treeifyError(typed.error) },
        });
      }
      return typed.data as Record<string, unknown>;
    },
  };
}
