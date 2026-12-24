import { randomUUID } from 'node:crypto';

/** Path prefix of the capture area: any `POST` or `PUT` under it is recorded (WP-408b). */
export const CAPTURE_PREFIX = '/capture/';

/** Control prefix of the read-back API; it does not start with the capture prefix. */
export const CAPTURES_API = '/_captures';

/** Largest body the capture area reads: the section 4 file cap. */
export const CAPTURE_MAX_BODY_BYTES = 50 * 1024 * 1024;

/** Defaults for the store bounds; `SPUR_SIM_CAPTURE_MAX_COUNT` and `..._MAX_BYTES` replace them. */
export const DEFAULT_CAPTURE_MAX_COUNT = 1000;
export const DEFAULT_CAPTURE_MAX_BYTES = 256 * 1024 * 1024;

/** One request the capture area recorded. */
export interface Capture {
  id: string;
  method: 'POST' | 'PUT';
  /** The full path, including the capture prefix, as sent (no query). */
  path: string;
  /** The raw query string without the leading `?`; empty when none. */
  query: string;
  /** Header names lower-cased; repeated headers joined with `, `. */
  headers: Record<string, string>;
  body: Buffer;
  /** Receive time, milliseconds since the epoch. */
  receivedAt: number;
}

/** What the read-back list shows for one capture: everything but the body. */
export type CaptureSummary = Omit<Capture, 'body'> & { size: number };

export interface CaptureLimits {
  /** Most captures kept; the oldest is dropped first. */
  maxCount: number;
  /** Most bytes kept (bodies plus path, query and headers); the oldest is dropped first. */
  maxBytes: number;
}

const textBytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Bytes one capture counts against the store's byte bound. */
export function captureCost(capture: Omit<Capture, 'id' | 'receivedAt'>): number {
  let cost = capture.body.length + textBytes(capture.path) + textBytes(capture.query);
  for (const [name, value] of Object.entries(capture.headers)) {
    cost += textBytes(name) + textBytes(value);
  }
  return cost;
}

/**
 * The requests the capture area received, in memory only, oldest first. Bounded by count and
 * by bytes: adding past either bound drops the oldest captures first.
 */
export class CaptureStore {
  readonly limits: CaptureLimits;
  readonly #captures: { capture: Capture; cost: number }[] = [];
  #bytes = 0;

  constructor(limits: Partial<CaptureLimits> = {}) {
    this.limits = {
      maxCount: limits.maxCount ?? DEFAULT_CAPTURE_MAX_COUNT,
      maxBytes: limits.maxBytes ?? DEFAULT_CAPTURE_MAX_BYTES,
    };
  }

  /** Captures held and the bytes they count. */
  get size(): { count: number; bytes: number } {
    return { count: this.#captures.length, bytes: this.#bytes };
  }

  /**
   * Records one request and returns it, or `undefined` when it alone is larger than the byte
   * bound (nothing is recorded and nothing is dropped).
   */
  add(request: Omit<Capture, 'id'>): Capture | undefined {
    const cost = captureCost(request);
    if (cost > this.limits.maxBytes) return undefined;
    // Own copy of the body, so a pooled buffer slice never holds more memory than counted.
    const body = Buffer.allocUnsafeSlow(request.body.length);
    request.body.copy(body);
    const capture: Capture = { ...request, body, id: randomUUID() };
    this.#captures.push({ capture, cost });
    this.#bytes += cost;
    while (this.#captures.length > this.limits.maxCount || this.#bytes > this.limits.maxBytes) {
      const dropped = this.#captures.shift();
      if (dropped) this.#bytes -= dropped.cost;
    }
    return capture;
  }

  /** Captures whose path starts with `prefix` and received at or after `since`, oldest first. */
  list(prefix: string, since = 0): CaptureSummary[] {
    return this.#captures
      .filter(({ capture }) => capture.path.startsWith(prefix) && capture.receivedAt >= since)
      .map(({ capture: { body, ...rest } }) => ({ ...rest, size: body.length }));
  }

  get(id: string): Capture | undefined {
    return this.#captures.find(({ capture }) => capture.id === id)?.capture;
  }

  /** Removes the captures whose path starts with `prefix`; returns how many. */
  delete(prefix: string): number {
    let removed = 0;
    for (let i = this.#captures.length - 1; i >= 0; i--) {
      const entry = this.#captures[i];
      if (entry?.capture.path.startsWith(prefix)) {
        this.#captures.splice(i, 1);
        this.#bytes -= entry.cost;
        removed++;
      }
    }
    return removed;
  }
}
