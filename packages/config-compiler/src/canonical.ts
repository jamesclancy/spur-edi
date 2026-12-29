import { createHash } from 'node:crypto';
import { SpurError } from '@spur/domain';
import type { CompiledConfig } from '@spur/ports';

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Canonical JSON (REQ-ARC-006 determinism): object keys sorted by UTF-16 code unit, no
 * whitespace, `undefined` properties left out. Arrays keep their order; the compiler sorts them
 * by stable keys before calling this. Only JSON values are accepted.
 */
export function canonicalJson(value: unknown): string {
  return write(value, []);
}

function write(value: unknown, path: PropertyKey[]): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw notJson(path);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item, i) => (item === undefined ? 'null' : write(item, [...path, i]))).join(',')}]`;
  }
  if (isPlainObject(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort(compareStrings);
    return `{${keys.map((k) => `${JSON.stringify(k)}:${write(value[k], [...path, k])}`).join(',')}}`;
  }
  throw notJson(path);
}

const notJson = (path: PropertyKey[]): SpurError =>
  new SpurError('INTERNAL', 'Config snapshot holds a value that is not JSON', {
    details: { path: path.map(String).join('.') },
  });

/** Locale-independent string order, so sorting gives the same result on every host. */
export function compareStrings(a: string, b: string): number {
  if (a < b) return -1;
  return a > b ? 1 : 0;
}

export function sha256Hex(data: string | Uint8Array): string {
  return createHash('sha256').update(data).digest('hex');
}

/** The parts of a snapshot that describe one publication, not the configuration. */
type PublicationFields = 'version' | 'checksum' | 'builtAt';

/**
 * SHA-256 of the canonical JSON of the configuration content, without `version`, `checksum` and
 * `builtAt`: the same configuration always has the same checksum, whenever it is compiled. An
 * empty `alertRules` or `webhooks` is left out, so a configuration without them keeps the checksum
 * it had before CR-042 and CR-092 added them.
 */
export function configChecksum(config: Omit<CompiledConfig, PublicationFields>): string {
  const {
    version: _v,
    checksum: _c,
    builtAt: _b,
    alertRules,
    webhooks,
    ...rest
  } = config as CompiledConfig;
  const content = {
    ...rest,
    ...(alertRules === undefined || alertRules.length === 0 ? {} : { alertRules }),
    ...(webhooks === undefined || webhooks.length === 0 ? {} : { webhooks }),
  };
  return sha256Hex(canonicalJson(content));
}
