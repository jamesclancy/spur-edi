import { SpurError } from '@spur/domain';

/** A response body: undici's body, or any byte stream in tests. */
export type ByteStream = AsyncIterable<unknown> & { destroy(error?: Error): unknown };

/**
 * Reads a body up to `max` bytes. A larger body is destroyed as soon as the cap is passed, so no
 * more than the cap plus one chunk is read, and fails with FILE_TOO_LARGE.
 */
export async function readCapped(body: ByteStream, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of body) {
    size += (chunk as Buffer).length;
    if (size > max) {
      body.destroy();
      throw new SpurError('FILE_TOO_LARGE', 'The response body is larger than the size cap');
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** Reads a body to its end and returns its size, keeping none of it. */
export async function drain(body: AsyncIterable<unknown>): Promise<number> {
  let size = 0;
  for await (const chunk of body) size += (chunk as Buffer).length;
  return size;
}
