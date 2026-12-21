import type { Readable } from 'node:stream';
import { expect } from 'vitest';

/** Builds an adapter under test; the suite calls it before each test. */
export type AdapterFactory<H> = () => Promise<H>;
/** Releases what the factory built; the suite calls it after each test. */
export type AdapterCleanup<H> = (harness: H) => Promise<void>;

/** Asserts that `promise` rejects with a SpurError, optionally with `code`. */
export async function expectSpurError(promise: Promise<unknown>, code?: string): Promise<void> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error, 'expected a rejection').toBeInstanceOf(Error);
  expect((error as Error).name).toBe('SpurError');
  if (code !== undefined) expect((error as { code?: string }).code).toBe(code);
}

export async function readAll(stream: Readable): Promise<Uint8Array> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk as Uint8Array));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

/** Polls `check` until it stops throwing or `timeoutMs` passes. */
export async function eventually(
  check: () => void | Promise<void>,
  timeoutMs = 3000,
): Promise<void> {
  const deadline = performance.now() + timeoutMs;
  for (;;) {
    try {
      await check();
      return;
    } catch (error) {
      if (performance.now() > deadline) throw error;
      await sleep(5);
    }
  }
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
