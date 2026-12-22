import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import {
  type BigboxConfig,
  type ChaosConfig,
  type FlatfileConfig,
  loadPersona,
  type PersonaConfig,
  type PersonaName,
  type RetailcoConfig,
} from '../src/config.ts';

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

export const onCleanup = (fn: () => Promise<void>): void => {
  cleanups.push(fn);
};

export async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'spur-sim-test-'));
  onCleanup(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const FAST = { responseTimeoutSeconds: 0.3, pollIntervalMs: 20, settleMs: 0 };

/** A committed persona with test timings. */
export function persona<N extends PersonaName>(
  name: N,
  overrides: Partial<PersonaConfig> = {},
): Extract<PersonaConfig, { persona: N }> {
  return { ...loadPersona(name), timing: FAST, ...overrides } as Extract<
    PersonaConfig,
    { persona: N }
  >;
}

export const retailco = (o: Partial<RetailcoConfig> = {}) => persona('retailco', o);
export const bigbox = (o: Partial<BigboxConfig> = {}) => persona('bigbox', o);
export const flatfile = (o: Partial<FlatfileConfig> = {}) => persona('flatfile', o);
export function chaos(o: Partial<ChaosConfig> = {}): ChaosConfig {
  const base = persona('chaos');
  return {
    ...base,
    ...o,
    faults: {
      ...base.faults,
      duplicateGapMs: 10,
      ackDelaySeconds: 0.05,
      latencyMs: 30,
      bytesPerSecond: 1_000_000,
      dropAfterBytes: 4096,
      flakyFileLines: 400,
      ...o.faults,
    },
  };
}
