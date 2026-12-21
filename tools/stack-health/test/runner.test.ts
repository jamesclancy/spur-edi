import { describe, expect, it } from 'vitest';
import { STACK_SERVICES } from '../src/config.ts';
import { formatResult, type Probe, waitForAll, waitForProbe } from '../src/runner.ts';
import { stackProbes } from '../src/stack.ts';
import { clock, testConfig } from './fakes.ts';

const failingThen = (name: string, failures: number): Probe => {
  let calls = 0;
  return {
    name,
    async check() {
      calls += 1;
      if (calls <= failures) throw new Error(`not yet (${calls})`);
    },
  };
};

describe('runner', () => {
  it('G0 retries a probe until it passes and reports attempts', async () => {
    const result = await waitForProbe(failingThen('postgres', 2), {
      timeoutMs: 2_000,
      intervalMs: 5,
    });
    expect(result).toMatchObject({ name: 'postgres', ok: true, attempts: 3 });
  });

  it('AC6 gives up after the timeout and keeps the last error', async () => {
    const result = await waitForProbe(failingThen('opensearch', 1_000_000), {
      timeoutMs: 60,
      intervalMs: 10,
    });
    expect(result.ok).toBe(false);
    expect(result.name).toBe('opensearch');
    expect(result.error).toMatch(/^not yet/);
    expect(result.elapsedMs).toBeGreaterThanOrEqual(60);
  });

  it('AC6 abandons a hanging attempt', async () => {
    const hanging: Probe = { name: 'ftp', check: () => new Promise(() => undefined) };
    const result = await waitForProbe(hanging, {
      timeoutMs: 100,
      attemptTimeoutMs: 30,
      intervalMs: 5,
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/attempt timed out after \d+ ms/);
  });

  it('G0 runs probes in parallel and keeps their order', async () => {
    const results = await waitForAll([failingThen('a', 1), failingThen('b', 0)], {
      timeoutMs: 1_000,
      intervalMs: 5,
    });
    expect(results.map((r) => [r.name, r.ok])).toEqual([
      ['a', true],
      ['b', true],
    ]);
  });

  it('G0 prints one line per service with time to healthy; AC6 names the failing service', () => {
    expect(formatResult({ name: 'postgres', ok: true, elapsedMs: 2_430, attempts: 3 })).toBe(
      `ok    ${'postgres'.padEnd(20)}2.4s`,
    );
    expect(
      formatResult({
        name: 'opensearch',
        ok: false,
        elapsedMs: 5_000,
        attempts: 5,
        error: 'ECONNREFUSED',
      }),
    ).toBe(`FAIL  ${'opensearch'.padEnd(20)}unhealthy after 5.0s (5 attempts): ECONNREFUSED`);
    expect(formatResult({ name: 'x', ok: false, elapsedMs: 0, attempts: 0 })).toMatch(
      /unknown error$/,
    );
  });

  it('G0 has one probe per service in the WP-002 table', () => {
    expect(stackProbes(testConfig(), clock).map((p) => p.name)).toEqual([...STACK_SERVICES]);
  });

  it('AC6 every probe fails against a stopped stack', async () => {
    const results = await waitForAll(stackProbes(testConfig(), clock), {
      timeoutMs: 300,
      intervalMs: 50,
    });
    expect(results.filter((r) => r.ok)).toEqual([]);
  });
});
