import { isSpurError, SpurError } from '@spur/domain';
import type { CompiledChannel, SecretStore } from '@spur/ports';
import type { ChannelRegistry } from './registry.ts';
import type { SecretField, Secrets } from './types.ts';

// REQ-CH-004, REQ-SEC-003, REQ-DB-006: secrets are read only through the SecretStore port.
// Errors and log lines name the channel, the ref and field names, never a value.

/**
 * Reads and checks a channel's secrets. Returns only the fields the adapter declares.
 * CONFIG_INVALID when the channel has no `secretRef` but needs secrets, when the ref is
 * unknown, or when a required field is missing (the error names the missing fields).
 */
export async function resolveSecrets(
  channel: Pick<CompiledChannel, 'id' | 'type' | 'secretRef'>,
  secretStore: SecretStore,
  adapter: { secretFields: readonly SecretField[] },
): Promise<Secrets> {
  const fields = adapter.secretFields;
  const required = fields.filter((f) => f.required).map((f) => f.name);
  if (channel.secretRef === undefined) {
    if (required.length === 0) return {};
    throw new SpurError('CONFIG_INVALID', 'Channel needs secrets but has no secret reference', {
      details: { channelId: channel.id, type: channel.type, missing: required },
    });
  }
  if (fields.length === 0) return {};
  let stored: Record<string, string>;
  try {
    stored = await secretStore.get(channel.secretRef);
  } catch (error) {
    if (isSpurError(error) && error.code === 'NOT_FOUND') {
      throw new SpurError('CONFIG_INVALID', 'Channel secret reference not found', {
        details: { channelId: channel.id, type: channel.type },
      });
    }
    throw error;
  }
  const missing = required.filter((name) => !hasValue(stored, name));
  if (missing.length > 0) {
    throw new SpurError('CONFIG_INVALID', 'Channel secret is missing required fields', {
      details: { channelId: channel.id, type: channel.type, missing },
    });
  }
  const secrets: Secrets = {};
  for (const field of fields) {
    if (hasValue(stored, field.name)) secrets[field.name] = stored[field.name] as string;
  }
  return secrets;
}

const hasValue = (value: Record<string, unknown>, name: string): boolean =>
  Object.hasOwn(value, name) && typeof value[name] === 'string' && value[name] !== '';

/**
 * Validates a secret value for `setChannelSecret` (WP-502) against a type's secret fields:
 * a record of non-empty strings with every required field and no unknown field. Errors name
 * fields only.
 */
export function validateSecretInput(
  registry: Pick<ChannelRegistry, 'secretFields' | 'types'>,
  type: string,
  value: unknown,
): Secrets {
  if (!registry.types().some((t) => t.type === type)) {
    throw new SpurError('CONFIG_INVALID', 'Unknown channel type', { details: { type } });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new SpurError('CONFIG_INVALID', 'Secret value must be an object of strings', {
      details: { type },
    });
  }
  const record = value as Record<string, unknown>;
  const fields = registry.secretFields(type);
  const known = new Set(fields.map((f) => f.name));
  const unknown = Object.keys(record).filter((k) => !known.has(k));
  const notString = Object.keys(record).filter(
    (k) => known.has(k) && (typeof record[k] !== 'string' || record[k] === ''),
  );
  const missing = fields
    .filter((f) => f.required && !Object.hasOwn(record, f.name))
    .map((f) => f.name);
  if (unknown.length > 0 || notString.length > 0 || missing.length > 0) {
    throw new SpurError('CONFIG_INVALID', 'Invalid channel secret', {
      details: { type, unknown, invalid: notString, missing },
    });
  }
  return { ...(record as Secrets) };
}
