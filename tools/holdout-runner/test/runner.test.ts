import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { UsageError } from '../src/errors.ts';
import { loadScenarios } from '../src/manifest.ts';
import { runScenario, runScenarios } from '../src/runner.ts';
import { SetupError, type Target } from '../src/target.ts';
import { fakeTarget, happy, OUTPUT, tempRoot, writeScenario } from './helpers.ts';

const fast = { pollMs: 20 };

async function one(over: Record<string, unknown> = {}, files: Record<string, string> = {}) {
  const root = await tempRoot();
  await writeScenario(root, 'orders', over, files);
  const [scenario] = await loadScenarios(root);
  if (scenario === undefined) throw new Error('no scenario');
  return scenario;
}

describe('runner (format "Running", section 17)', () => {
  it('AC1 a scenario whose expectations hold passes', async () => {
    const target = fakeTarget();
    const result = await runScenario(
      target,
      await one({ secrets: { out: { password: 'pw' } } }),
      fast,
    );
    expect(result).toEqual({
      name: 'orders',
      description: 'Synthetic orders to JSON.',
      set: 'A',
      critical: true,
      passed: true,
      symptoms: [],
    });
    expect(target.setups[0]).toMatchObject({
      name: 'orders',
      secrets: { out: { password: 'pw' } },
      channels: ['in', 'out'],
    });
    expect(Buffer.from(target.setups[0]?.bundle ?? []).toString()).toBe('synthetic bundle');
  });

  it('AC6 each scenario runs in its own tenant, and the bundle is applied before any drop', async () => {
    const root = await tempRoot();
    for (const name of ['a', 'b', 'c']) {
      await writeScenario(root, name, {
        inbound: [
          { channel: 'in', file: 'inbound/orders.edi', name: `${name}-1.edi` },
          { channel: 'in', file: 'inbound/orders.edi', name: `${name}-2.edi`, afterSeconds: 0.05 },
        ],
        expect: {},
      });
    }
    const target = fakeTarget(() => {});
    const results = await runScenarios(target, await loadScenarios(root), 2, fast);
    expect(results.map((r) => [r.name, r.passed])).toEqual([
      ['a', true],
      ['b', true],
      ['c', true],
    ]);
    const tenants = target.events.filter((e) => e.startsWith('open')).map((e) => e.split(' ')[2]);
    expect(new Set(tenants).size).toBe(3);
    for (const tenant of tenants) {
      const mine = target.events.filter((e) => e.split(' ').includes(String(tenant)));
      expect(mine.map((e) => e.split(' ')[0])).toEqual(['open', 'apply', 'drop', 'drop', 'close']);
      // Inbound files are dropped in order.
      expect(mine[2]).toMatch(/-1\.edi$/);
      expect(mine[3]).toMatch(/-2\.edi$/);
    }
  });

  it('AC4 a scenario whose expectations do not hold within timeBudgetSeconds fails with a time-budget symptom', async () => {
    const started = Date.now();
    const result = await runScenario(
      fakeTarget(() => {}),
      await one({ timeBudgetSeconds: 0.3 }),
      fast,
    );
    expect(Date.now() - started).toBeLessThan(2_000);
    expect(result.passed).toBe(false);
    expect(result.symptoms).toEqual([
      'expected outbound file 1 on channel out not found within 0.3 s',
      'artifact kind=file direction=in filename=orders.edi: expected at least 1 match, got 0 within 0.3 s',
    ]);
  });

  it('AC4 artifacts still queued or processing when the budget passes fail the scenario', async () => {
    const result = await runScenario(
      fakeTarget((drop, stack) => {
        happy(drop, stack);
        stack.artifacts.push({
          kind: 'document',
          direction: 'in',
          status: 'processing',
          stage: 'parsed',
          ackState: 'none',
        });
      }),
      await one({ timeBudgetSeconds: 0.2 }),
      fast,
    );
    expect(result.symptoms).toEqual(['artifacts still queued or processing after 0.2 s']);
  });

  it('AC4 inbound files not yet dropped when the budget passes fail the scenario', async () => {
    const result = await runScenario(
      fakeTarget(),
      await one({
        inbound: [
          { channel: 'in', file: 'inbound/orders.edi' },
          { channel: 'in', file: 'inbound/orders.edi', name: 'late.edi', afterSeconds: 0.4 },
        ],
        timeBudgetSeconds: 0.1,
      }),
      fast,
    );
    expect(result.symptoms).toEqual(['inbound files not all dropped within 0.1 s']);
  });

  it('AC4 a drop scheduled long after the budget does not hold the run past it', async () => {
    const begun = Date.now();
    const result = await runScenario(
      fakeTarget(),
      await one({
        inbound: [
          { channel: 'in', file: 'inbound/orders.edi' },
          { channel: 'in', file: 'inbound/orders.edi', name: 'late.edi', afterSeconds: 30 },
        ],
        timeBudgetSeconds: 0.1,
      }),
      fast,
    );
    expect(result.symptoms).toEqual(['inbound files not all dropped within 0.1 s']);
    expect(Date.now() - begun).toBeLessThan(5_000);
  });

  it('AC3a outbound checks run once expectations hold: a duplicate delivery fails the scenario', async () => {
    const result = await runScenario(
      fakeTarget((drop, stack) => {
        happy(drop, stack);
        stack.outbound.get('out')?.push({ name: 'order-2.json', bytes: Buffer.from(OUTPUT) });
      }),
      await one(),
      fast,
    );
    expect(result.symptoms).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
  });

  it('AC3a a read taken before the last drop returned never passes the scenario: a duplicate delivered while it ran still fails', async () => {
    // The stack writes the first copy, then holds the drop open until the runner has read the
    // outbound channel; the second copy lands and the drop returns while that read is in flight.
    const outbound: { name: string; bytes: Buffer }[] = [];
    let release!: () => void;
    const reading = new Promise<void>((resolve) => {
      release = resolve;
    });
    let dropDone: Promise<void> | undefined;
    let held = false;
    const target: Target = {
      async open() {
        return {
          tenantId: 't1',
          outboundChannels: ['out'],
          drop(): Promise<void> {
            dropDone = (async () => {
              outbound.push({ name: 'order-1.json', bytes: Buffer.from(OUTPUT) });
              await reading;
              outbound.push({ name: 'order-2.json', bytes: Buffer.from(OUTPUT) });
            })();
            return dropDone;
          },
          async outbound() {
            const snapshot = [...outbound];
            // The first read that sees the first copy: the drop finishes before it returns.
            if (dropDone !== undefined && !held) {
              held = true;
              release();
              await dropDone;
            }
            return snapshot;
          },
          artifacts: async () => [],
          close: async () => {},
        };
      },
      close: async () => {},
    };
    const result = await runScenario(
      target,
      await one({
        expect: {
          outbound: [
            { channel: 'out', name: '*.json', file: 'expected/order.json', compare: 'semantic' },
          ],
        },
      }),
      fast,
    );
    expect(result.symptoms).toEqual([
      'expected outbound file 1 on channel out delivered more than once',
    ]);
  });

  it('format setup and drop failures fail the scenario without quoting other errors', async () => {
    const failing = (error: Error): Target => ({
      open: async () => {
        throw error;
      },
      close: async () => {},
    });
    const scenario = await one();
    expect(
      (
        await runScenario(
          failing(new SetupError('the bundle import ended with an error')),
          scenario,
        )
      ).symptoms,
    ).toEqual(['setup failed: the bundle import ended with an error']);
    expect((await runScenario(failing(new Error('secret detail')), scenario)).symptoms).toEqual([
      'setup failed: unexpected error (see the stack logs)',
    ]);
    const target = fakeTarget(() => {
      throw new Error('disk full');
    });
    expect((await runScenario(target, scenario, fast)).symptoms).toEqual([
      'dropping an inbound file failed: unexpected error (see the stack logs)',
    ]);
    expect(target.events.at(-1)).toMatch(/^close/);
  });

  it('format an expected outbound file that cannot be read is a usage error, not a crash', async () => {
    const scenario = await one();
    await rm(join(scenario.folder, 'expected/order.json'));
    const target = fakeTarget();
    await expect(runScenario(target, scenario, fast)).rejects.toThrow(UsageError);
    await expect(runScenario(target, scenario, fast)).rejects.toThrow(
      'Scenario orders: an expected outbound file cannot be read',
    );
    expect(target.setups).toEqual([]);
  });
});
