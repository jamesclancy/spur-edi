// The Lambda-compatible handler (WP-113 AC5, Q-032): invoked locally, it returns the same JSON
// shape as the local runner.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { handler } from '../src/handler.ts';
import { runBenchmark } from '../src/runner.ts';
import { type BenchConfigInput, benchResultSchema } from '../src/schema.ts';

const workDir = mkdtempSync(join(tmpdir(), 'spur-codec-bench-handler-'));
afterAll(() => rmSync(workDir, { recursive: true, force: true }));

/** Every key path of a JSON value, arrays reduced to their first element. */
function shape(value: unknown, path = ''): string[] {
  if (Array.isArray(value))
    return [`${path}[]`, ...(value.length > 0 ? shape(value[0], `${path}[]`) : [])];
  if (value === null || typeof value !== 'object')
    return [`${path}:${value === null ? 'null' : typeof value}`];
  return Object.keys(value)
    .sort()
    .flatMap((key) => shape((value as Record<string, unknown>)[key], `${path}.${key}`));
}

describe('Lambda handler', { timeout: 300_000 }, () => {
  const event: BenchConfigInput = {
    codecs: ['edifact'],
    operations: ['tokenize', 'scan'],
    bytes: 16 * 1024,
    iterations: 1,
    memoryRunBytes: 64 * 1024,
    workDir,
  };

  it('Q-032 AC5 invoked locally, returns the same JSON shape as the local runner', async () => {
    const fromHandler = await handler(event);
    const fromRunner = runBenchmark(event);
    expect(benchResultSchema.parse(fromHandler)).toEqual(fromHandler);
    expect(shape(fromHandler)).toEqual(shape(fromRunner));
    expect(fromHandler.config).toEqual(fromRunner.config);
    expect(fromHandler.runs.map((r) => `${r.codec}:${r.operation}`)).toEqual([
      'edifact:tokenize',
      'edifact:scan',
    ]);
    expect(fromHandler.memoryRuns.map((r) => r.profile)).toEqual(['bulk', 'orders']);
    // The result is plain JSON: what a Lambda returns.
    expect(JSON.parse(JSON.stringify(fromHandler))).toEqual(fromHandler);
  });

  it('Q-032 an invalid event is refused', async () => {
    await expect(handler({ bytes: 1 })).rejects.toThrow();
    await expect(handler({ unknown: true })).rejects.toThrow();
  });
});
