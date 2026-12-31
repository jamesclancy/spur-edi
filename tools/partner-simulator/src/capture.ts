import { randomUUID } from 'node:crypto';

/** Path prefix of the capture area: any `POST` or `PUT` under it is recorded (WP-408b). */
export const CAPTURE_PREFIX = '/capture/';

/**
 * Path prefix of the event webhook receiver (WP-837, CR-093 section 2): any `POST` under it is
 * recorded with its headers and body, as the capture area records, and answered `200` at once, so
 * a signed delivery can be checked later. Each holdout scenario posts under a path of its own and
 * reads it back through `/_captures?prefix=`. Behaviours never apply here.
 */
export const EVENT_WEBHOOK_PREFIX = '/event-webhooks/';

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
  /**
   * The status the request was answered with: `200` normally, a behaviour's status otherwise
   * (WP-408c), or `null` when a behaviour dropped the connection without an answer.
   */
  answeredStatus: number | null;
}

/** What `CaptureStore.add` takes: a capture without its id; `answeredStatus` defaults to `200`. */
export type CaptureInput = Omit<Capture, 'id' | 'answeredStatus'> & {
  answeredStatus?: number | null;
};

/** What the read-back list shows for one capture: everything but the body. */
export type CaptureSummary = Omit<Capture, 'body'> & { size: number };

export interface CaptureLimits {
  /** Most captures kept; the oldest is dropped first. */
  maxCount: number;
  /** Most bytes kept (bodies plus path, query and headers); the oldest is dropped first. */
  maxBytes: number;
}

/**
 * Which captures a list or delete takes: a string is a path prefix (WP-408b), `{ path }` the one
 * exact path (WP-408d), so `/capture/a` does not take `/capture/ab`.
 */
export type CaptureMatch = string | { path: string };

const matches = (match: CaptureMatch, path: string): boolean =>
  typeof match === 'string' ? path.startsWith(match) : path === match.path;

const textBytes = (s: string): number => Buffer.byteLength(s, 'utf8');

/** Bytes one capture counts against the store's byte bound. */
export function captureCost(capture: Pick<Capture, 'body' | 'path' | 'query' | 'headers'>): number {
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
  add(request: CaptureInput): Capture | undefined {
    const cost = captureCost(request);
    if (cost > this.limits.maxBytes) return undefined;
    // Own copy of the body, so a pooled buffer slice never holds more memory than counted.
    const body = Buffer.allocUnsafeSlow(request.body.length);
    request.body.copy(body);
    const capture: Capture = {
      ...request,
      answeredStatus: request.answeredStatus === undefined ? 200 : request.answeredStatus,
      body,
      id: randomUUID(),
    };
    this.#captures.push({ capture, cost });
    this.#bytes += cost;
    while (this.#captures.length > this.limits.maxCount || this.#bytes > this.limits.maxBytes) {
      const dropped = this.#captures.shift();
      if (dropped) this.#bytes -= dropped.cost;
    }
    return capture;
  }

  /** Captures `match` takes and received at or after `since`, oldest first. */
  list(match: CaptureMatch, since = 0): CaptureSummary[] {
    return this.#captures
      .filter(({ capture }) => matches(match, capture.path) && capture.receivedAt >= since)
      .map(({ capture: { body, ...rest } }) => ({ ...rest, size: body.length }));
  }

  get(id: string): Capture | undefined {
    return this.#captures.find(({ capture }) => capture.id === id)?.capture;
  }

  /** Removes the captures `match` takes; returns how many. */
  delete(match: CaptureMatch): number {
    let removed = 0;
    for (let i = this.#captures.length - 1; i >= 0; i--) {
      const entry = this.#captures[i];
      if (entry && matches(match, entry.capture.path)) {
        this.#captures.splice(i, 1);
        this.#bytes -= entry.cost;
        removed++;
      }
    }
    return removed;
  }
}

/** Control path of the behaviours API (WP-408c), under the read-back prefix. */
export const BEHAVIOUR_API = `${CAPTURES_API}/behaviour`;

/** Longest delay a behaviour may add: five minutes. */
export const MAX_BEHAVIOUR_DELAY_MS = 300_000;

/** Most behaviours held at once, so the table stays bounded. */
export const MAX_BEHAVIOURS = 1000;

/**
 * How the capture area answers requests under a prefix or on one path (WP-408c, WP-717, CR-037
 * section 11 `status` faults): wait `delayMs`, then drop the connection or answer `status`, for the next `times`
 * requests (`null`: until deleted). The request is captured either way.
 */
export interface Behaviour {
  status: number;
  times: number | null;
  delayMs: number;
  drop: boolean;
}

/**
 * One behaviour as listed: its prefix, or its one exact path (WP-717), and the requests it still
 * applies to.
 */
export type BehaviourEntry = Behaviour & ({ prefix: string } | { path: string });

/** What a request under a behaviour gets: the behaviour's answer, or the normal one. */
export type Answer = Pick<Behaviour, 'status' | 'delayMs' | 'drop'>;

/**
 * The capture area's behaviours, each on a path prefix (WP-408c) or on one exact path (WP-717,
 * as `CaptureMatch` takes captures): a behaviour on `{ path: '/capture/a' }` does not apply to
 * `/capture/a/b`. A request takes the behaviour on its exact path first, else the one with the
 * longest prefix it falls under.
 */
export class BehaviourTable {
  readonly #byPrefix = new Map<string, Behaviour>();
  readonly #byPath = new Map<string, Behaviour>();

  #mapOf(match: CaptureMatch): [Map<string, Behaviour>, string] {
    return typeof match === 'string' ? [this.#byPrefix, match] : [this.#byPath, match.path];
  }

  /** Sets (or replaces) the behaviour for `match`; `false` when the table is full. */
  set(match: CaptureMatch, behaviour: Behaviour): boolean {
    const [map, key] = this.#mapOf(match);
    if (!map.has(key) && this.#byPrefix.size + this.#byPath.size >= MAX_BEHAVIOURS) return false;
    map.set(key, { ...behaviour });
    return true;
  }

  /** Ends the behaviour for exactly `match` at once; `true` when there was one. */
  delete(match: CaptureMatch): boolean {
    const [map, key] = this.#mapOf(match);
    return map.delete(key);
  }

  list(): BehaviourEntry[] {
    return [
      ...[...this.#byPrefix].map(([prefix, b]) => ({ prefix, ...b })),
      ...[...this.#byPath].map(([path, b]) => ({ path, ...b })),
    ];
  }

  /** The behaviour `path` takes and where it is held: its exact path, else its longest prefix. */
  #match(path: string): [Map<string, Behaviour>, string] | undefined {
    if (this.#byPath.has(path)) return [this.#byPath, path];
    let match: string | undefined;
    for (const prefix of this.#byPrefix.keys()) {
      if (path.startsWith(prefix) && (match === undefined || prefix.length > match.length)) {
        match = prefix;
      }
    }
    return match === undefined ? undefined : [this.#byPrefix, match];
  }

  /** The answer `take(path)` would give, without counting the request. */
  peek(path: string): Answer | undefined {
    const match = this.#match(path);
    const behaviour = match?.[0].get(match[1]);
    if (!behaviour) return undefined;
    return { status: behaviour.status, delayMs: behaviour.delayMs, drop: behaviour.drop };
  }

  /**
   * The answer for one request to `path`, counting it against the behaviour it takes; a
   * behaviour whose `times` runs out ends by itself. `undefined`: answer normally.
   */
  take(path: string): Answer | undefined {
    const match = this.#match(path);
    if (match === undefined) return undefined;
    const [map, key] = match;
    const behaviour = map.get(key);
    if (!behaviour) return undefined;
    if (behaviour.times !== null) {
      behaviour.times -= 1;
      if (behaviour.times <= 0) map.delete(key);
    }
    return { status: behaviour.status, delayMs: behaviour.delayMs, drop: behaviour.drop };
  }
}
