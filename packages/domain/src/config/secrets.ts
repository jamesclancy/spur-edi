import type { z } from 'zod';

// REQ-DB-006: secrets never appear in any store. Configuration JSON is checked for
// keys named like a secret. Keys ending in `Ref` (for example `urlSecretRef`) hold a
// SecretStore reference, not a secret, and are allowed.
const SECRET_WORDS = ['password', 'passphrase', 'privatekey', 'secret', 'token', 'apikey'];

const normalize = (key: string): string => key.toLowerCase().replace(/[^a-z0-9]/g, '');

export function isSecretKey(key: string): boolean {
  const n = normalize(key);
  if (n.endsWith('ref')) return false;
  return SECRET_WORDS.some((word) => n.includes(word));
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** Paths of every secret-named key in a JSON value. */
export function findSecretKeys(value: unknown, path: PropertyKey[] = []): PropertyKey[][] {
  if (Array.isArray(value)) {
    return value.flatMap((item, i) => findSecretKeys(item, [...path, i]));
  }
  if (!isPlainObject(value)) return [];
  return Object.entries(value).flatMap(([key, item]) =>
    isSecretKey(key) ? [[...path, key]] : findSecretKeys(item, [...path, key]),
  );
}

/** Adds the secret-key check to a schema; the schema's type is unchanged. */
export function withoutSecretKeys<T extends z.ZodType>(schema: T): T {
  return schema.superRefine((value, ctx) => {
    for (const path of findSecretKeys(value)) {
      ctx.addIssue({
        code: 'custom',
        path,
        message: 'Secrets cannot be stored in configuration; use a secret reference (REQ-DB-006)',
      });
    }
  }) as T;
}

/** Copy of a JSON value with every secret-named key removed, for audit before/after images. */
export function redactSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactSecrets);
  if (!isPlainObject(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key]) => !isSecretKey(key))
      .map(([key, item]) => [key, redactSecrets(item)]),
  );
}
