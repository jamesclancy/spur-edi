import { addAbortSignal } from 'node:stream';
import type { IncomingFile } from '@spur/channels';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/** Default file size cap, 50 MB (NFR-06, section 4). SPEC-Q-254 */
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

/** Default large-file cap, 2 GiB (CR-044 open point 2). */
export const DEFAULT_LARGE_FILE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

const bytes = (fallback: number) =>
  z.string().regex(/^\d+$/).transform(Number).pipe(z.int().positive()).default(fallback);

type Env = Record<string, string | undefined>;

function bytesFrom(env: Env, name: string, fallback: number): number {
  const parsed = bytes(fallback).safeParse(env[name]);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', `${name} must be a positive whole number`);
  }
  return parsed.data;
}

/** The size cap from the worker's environment. Fails with CONFIG_INVALID on a bad value. */
export function maxFileBytesFrom(env: Env): number {
  return bytesFrom(env, 'SPUR_MAX_FILE_BYTES', DEFAULT_MAX_FILE_BYTES);
}

/** The large-file cap (CR-044) from the worker's environment, read like `maxFileBytesFrom`. */
export function largeFileMaxBytesFrom(env: Env): number {
  return bytesFrom(env, 'SPUR_LARGE_FILE_MAX_BYTES', DEFAULT_LARGE_FILE_MAX_BYTES);
}

/**
 * Default number of `large` attempts of one job before its file fails (CR-048, Q-800 revised). It
 * keeps the spirit of the queues' `maxReceiveCount` and of `ATTEMPT_LIMIT` while bounding a file that
 * always fails to 3 Fargate tasks.
 */
export const DEFAULT_LARGE_ATTEMPT_LIMIT = 3;

/** `SPUR_LARGE_ATTEMPT_LIMIT` from the worker's environment; CONFIG_INVALID on a bad value. */
export function largeAttemptLimitFrom(env: Env): number {
  return bytesFrom(env, 'SPUR_LARGE_ATTEMPT_LIMIT', DEFAULT_LARGE_ATTEMPT_LIMIT);
}

/**
 * Both caps of a worker (CR-044): files up to `maxFileBytes` run on Lambda, files above it and up
 * to `largeFileMaxBytes` on the `large` queue. Equal caps turn the large-file path off.
 */
export interface FileLimits {
  maxFileBytes: number;
  largeFileMaxBytes: number;
}

/** Both caps from the environment; a large-file cap below the Lambda cap is CONFIG_INVALID. */
export function fileLimitsFrom(env: Env): FileLimits {
  const limits = {
    maxFileBytes: maxFileBytesFrom(env),
    largeFileMaxBytes: largeFileMaxBytesFrom(env),
  };
  if (limits.largeFileMaxBytes < limits.maxFileBytes) {
    throw new SpurError(
      'CONFIG_INVALID',
      'SPUR_LARGE_FILE_MAX_BYTES must not be below SPUR_MAX_FILE_BYTES',
    );
  }
  return limits;
}

/** Downloads a file, stopping with FILE_TOO_LARGE at the first byte over the cap. */
export async function readCapped(
  file: IncomingFile,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  const tooLarge = (): SpurError =>
    new SpurError('FILE_TOO_LARGE', 'The file is larger than the size cap', {
      details: { maxBytes },
    });
  if (file.size !== undefined && file.size > maxBytes) throw tooLarge();
  const stream = await file.open();
  if (signal !== undefined) addAbortSignal(signal, stream);
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : (chunk as Uint8Array);
    size += bytes.length;
    // Leaving the loop destroys the stream.
    if (size > maxBytes) throw tooLarge();
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}
