import { describe, expect, it } from 'vitest';
import { handler } from '../src/handler.ts';
import { launchChild, runBenchmark } from '../src/runner.ts';
import { benchResultSchema } from '../src/schema.ts';
import { keysOf, TINY } from './fixtures.ts';

// WP-207 AC9 and the test plan's smoke run: a tiny order (5 lines, 2 runs per scenario) through
// the real runtime, in this process (the Lambda handler) and in a capped child process (the local
// runner). Only shapes and outcomes are checked, never times.

describe('WP-207 Lambda handler and runner smoke run', () => {
  it('AC9 the handler returns the same JSON shape as the local runner', async () => {
    const fromHandler = await handler(TINY);
    const fromRunner = await runBenchmark(TINY, { launch: launchChild });
    expect(benchResultSchema.parse(fromHandler)).toEqual(fromHandler);
    expect(benchResultSchema.parse(fromRunner)).toEqual(fromRunner);
    expect(keysOf(fromHandler)).toEqual(keysOf(fromRunner));
    expect(fromRunner.cappedBy).toBe('child-process');
    expect(fromHandler.cappedBy).toBe('none');
    expect(fromHandler.result.scenarios.section10.runs).toBe(2);
    expect(fromHandler.g2.evidence).toBe(false);
  }, 60_000);

  it('AC9 the handler validates its event and fills defaults', async () => {
    await expect(handler({ lines: 0 })).rejects.toThrow();
    await expect(handler({ unknown: 1 })).rejects.toThrow();
  });

  it('Q-229 a child that fails is reported with its exit code', async () => {
    // The child's own Zod schema refuses 0 lines, so it exits 1 at once, before any measuring.
    await expect(launchChild({ ...TINY, lines: 0 })).rejects.toThrow(
      /measured process failed \(exit 1\)/,
    );
  });
});
