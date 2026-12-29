// Reads a payload response up to a byte cap (WP-842, Q-1001). No Range header is sent, so the
// payload store's CORS rule needs no extra allowed header; the stream is cancelled at the cap.

/** One load: 256 KiB, the same cap as an MCP payload result (REQ-MCP-010). */
export const PAGE_BYTES = 256 * 1024;
/** "Load more" stops here; past it only "Download full file" is offered. */
export const MAX_VIEW_BYTES = 2 * 1024 * 1024;

export interface CappedRead {
  /** At most `limit` bytes from the start of the payload. */
  readonly bytes: Uint8Array;
  /** True when the payload is longer than `bytes`. */
  readonly truncated: boolean;
  /** The payload's full size from Content-Length, when the store sent it. */
  readonly totalBytes: number | null;
}

function contentLength(response: Response): number | null {
  const value = response.headers.get('content-length');
  if (value === null || !/^\d+$/.test(value)) return null;
  return Number(value);
}

/**
 * Reads at most `limit` bytes of `response`'s body, plus at most one network chunk past it, then
 * cancels the stream. Throws when the response is not a success.
 */
export async function readCapped(response: Response, limit: number): Promise<CappedRead> {
  if (!response.ok) throw new Error(`The payload store answered HTTP ${response.status}`);
  const totalBytes = contentLength(response);
  const reader = response.body?.getReader();
  if (!reader) return { bytes: new Uint8Array(0), truncated: false, totalBytes };
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    total += value.byteLength;
    if (total > limit) {
      truncated = true;
      await reader.cancel();
      break;
    }
  }
  const bytes = new Uint8Array(Math.min(total, limit));
  let offset = 0;
  for (const chunk of chunks) {
    const part = chunk.subarray(0, bytes.byteLength - offset);
    bytes.set(part, offset);
    offset += part.byteLength;
    if (offset === bytes.byteLength) break;
  }
  return { bytes, truncated, totalBytes };
}
