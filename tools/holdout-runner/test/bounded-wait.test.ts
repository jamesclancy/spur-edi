import { describe, expect, it } from 'vitest';
import { parseTargetConfig } from '../src/aws/config.ts';
import { createAwsTarget } from '../src/aws/target.ts';
import { waitUntil, within } from './bounded-wait.ts';

// WP-608i deliverable 7 and AC8: the bounded waits of the WP-608f AC6 Ctrl-C integration test.

describe('WP-608i bounded wait of the Ctrl-C test', () => {
  it('WP-608i AC8 the wait goes on when ready holds, fails at once with the symptom when the run settles first, and fails naming the deadline', async () => {
    const ready: string[] = [];
    setTimeout(() => ready.push('key'), 20);
    await expect(
      waitUntil(
        'ready',
        () => ready.length > 0,
        new Promise(() => {}),
        () => '',
        2_000,
        5,
      ),
    ).resolves.toBeUndefined();
    const started = Date.now();
    await expect(
      waitUntil(
        'ready',
        () => false,
        Promise.resolve({ symptoms: ['setup failed: creating the scenario tenant failed'] }),
        (r) => r.symptoms.join('; '),
        60_000,
        5,
      ),
    ).rejects.toThrow(
      'ready: the run ended first: setup failed: creating the scenario tenant failed',
    );
    expect(Date.now() - started).toBeLessThan(1_000);
    await expect(
      waitUntil(
        'ready',
        () => false,
        new Promise(() => {}),
        () => '',
        30,
        5,
      ),
    ).rejects.toThrow('ready: not within the 0 s deadline');
    // A rejected run reports its own error.
    await expect(
      waitUntil(
        'ready',
        () => false,
        Promise.reject(new Error('Scenario s: invalid manifest (steps)')),
        () => 'not used',
        60_000,
        5,
      ),
    ).rejects.toThrow('ready: the run ended first: Scenario s: invalid manifest (steps)');
    await expect(within('exited', Promise.resolve(130), 1_000)).resolves.toBe(130);
    await expect(within('exited', new Promise(() => {}), 20)).rejects.toThrow(
      'exited: not within the 0 s deadline',
    );
  });

  it('WP-608i AC8 a fake invoke that throws fails the setup before open returns, and the wait ends with that symptom within seconds', async () => {
    const config = parseTargetConfig(
      JSON.stringify({
        apiUrl: 'https://api.staging.example.test/graphql',
        migrate: { functionName: 'spur-staging-migrate', region: 'eu-west-1' },
        runnerEmail: 'holdout-runner@example.test',
        twins: {},
      }),
    );
    const target = createAwsTarget({
      config,
      invoke: async () => {
        throw new Error('test-only fault');
      },
      fetch: async () => {
        throw new Error('no fetch expected');
      },
    });
    const ready: string[] = [];
    const running = target
      .open({ name: 's', bundle: new Uint8Array([1]), secrets: {}, channels: [] })
      .then(
        () => 'opened',
        (error: unknown) => `setup failed: ${(error as Error).message}`,
      );
    const started = Date.now();
    await expect(
      waitUntil(
        'ready',
        () => ready.length > 0,
        running,
        (s) => String(s),
        60_000,
      ),
    ).rejects.toThrow(
      'ready: the run ended first: setup failed: creating the scenario tenant failed',
    );
    expect(Date.now() - started).toBeLessThan(5_000);
    await target.close();
  });
});
