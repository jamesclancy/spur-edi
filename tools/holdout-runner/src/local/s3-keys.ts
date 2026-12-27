import { readBundleArchive } from '@spur/domain';
import {
  mergeTwinTokens,
  replaceTokens,
  settingsTokens,
  TokenError,
  type TwinValues,
  tokenValues,
} from '../bindings.ts';
import { type ScenarioSetup, SetupError } from '../target.ts';
import type { TwinChannel } from './twins/driver.ts';
import type { TwinDrivers } from './twins/index.ts';

// CR-065 Amendment 1 (WP-608i deliverable 4): the `s3` twin principal's keys, for a scenario
// whose `s3` channel names them by `{twin.accessKeyId}` and `{twin.secretAccessKey}`. They are
// resolved before the scenario's tenant is made, and only after the `s3` driver's location rule
// (on `aws` the twin bucket and a scenario prefix, WP-608g) has passed for the channel as bound,
// so the keys never go to a channel on another bucket. Each value is registered with the report
// scrubber at once; on `aws` the key id rules run before the secret is read.

export const S3_KEY_TOKENS = ['{twin.accessKeyId}', '{twin.secretAccessKey}'] as const;

export interface S3Keys {
  accessKeyId: string;
  secretAccessKey: string;
}

export interface S3KeyDeps {
  kind: 'local' | 'aws';
  twins: TwinDrivers;
  values: Readonly<Record<string, TwinValues>>;
  /** Adds a resolved value to the report scrubber. */
  register(value: string): void;
  /** The `aws` key id rules: a problem naming the field only, or none. */
  checkAccessKeyId?: ((accessKeyId: string) => string | undefined) | undefined;
}

const usesKeys = (fields: Readonly<Record<string, string>>): boolean =>
  Object.values(fields).some((v) => (S3_KEY_TOKENS as readonly string[]).includes(v));

/**
 * The keys of each channel of `setup` whose secrets use the tokens, by channel code. A channel the
 * bundle lacks, or one not of type `s3` (the loader refuses that), is left to the setup.
 */
export async function resolveS3Keys(
  setup: ScenarioSetup,
  scenario: string,
  deps: S3KeyDeps,
): Promise<Map<string, S3Keys>> {
  const out = new Map<string, S3Keys>();
  const codes = Object.entries(setup.secrets)
    .filter(([, fields]) => usesKeys(fields))
    .map(([code]) => code);
  if (codes.length === 0) return out;
  const read = readBundleArchive(setup.bundle);
  if (!read.ok) return out;
  const bundle = new Map(read.content.channels.map((c) => [c.code, c]));
  const values = deps.values.s3;
  let keys: Promise<S3Keys> | undefined;
  for (const code of codes) {
    const row = bundle.get(code);
    if (row === undefined || String(row.type) !== 's3') continue;
    const driver = deps.twins.s3?.({ scenario });
    if (driver === undefined) continue;
    const channel: TwinChannel = {
      id: code,
      code,
      direction: String(row.direction).toLowerCase() === 'in' ? 'in' : 'out',
      type: 's3',
      settings: (row.settings ?? {}) as Record<string, unknown>,
    };
    try {
      const bound = setup.bindings?.[code]?.settings;
      if (bound !== undefined) {
        const base = driver.tokens?.(channel) ?? settingsTokens(channel.settings);
        const replaced = replaceTokens(bound, tokenValues(scenario, mergeTwinTokens(base, values)));
        channel.settings = { ...channel.settings, ...replaced };
      }
      // WP-608g: on `aws`, a channel bound to another bucket fails here, naming the channel.
      driver.claimKey(channel, {});
    } catch (error) {
      if (error instanceof TokenError) throw new SetupError(`channel ${code}: ${error.message}`);
      throw error;
    } finally {
      await driver.close().catch(() => {});
    }
    keys ??= resolveBoth(code, setup.root ?? '', values, deps);
    out.set(code, await keys);
  }
  return out;
}

async function resolveBoth(
  code: string,
  root: string,
  values: TwinValues | undefined,
  deps: S3KeyDeps,
): Promise<S3Keys> {
  const resolve = async (field: keyof S3Keys): Promise<string> => {
    const secret = values?.[field];
    if (secret === undefined) {
      throw new SetupError(`channel ${code}: {twin.${field}} has no value on target ${deps.kind}`);
    }
    const value = await secret.resolve(root);
    deps.register(value);
    return value;
  };
  const accessKeyId = await resolve('accessKeyId');
  const problem = deps.checkAccessKeyId?.(accessKeyId);
  if (problem !== undefined) throw new SetupError(problem);
  return { accessKeyId, secretAccessKey: await resolve('secretAccessKey') };
}
