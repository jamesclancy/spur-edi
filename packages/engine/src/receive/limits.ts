import { addAbortSignal } from 'node:stream';
import type { IncomingFile } from '@spur/channels';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/** Default file size cap, 50 MB (NFR-06, section 4). SPEC-Q-254 */
export const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;

const envSchema = z.object({
  SPUR_MAX_FILE_BYTES: z
    .string()
    .regex(/^\d+$/)
    .transform(Number)
    .pipe(z.int().positive())
    .default(DEFAULT_MAX_FILE_BYTES),
});

/** The size cap from the worker's environment. Fails with CONFIG_INVALID on a bad value. */
export function maxFileBytesFrom(env: Record<string, string | undefined>): number {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'SPUR_MAX_FILE_BYTES must be a positive whole number');
  }
  return parsed.data.SPUR_MAX_FILE_BYTES;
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
