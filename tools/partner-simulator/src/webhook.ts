/** One request body the webhook receiver accepted. */
export interface WebhookDelivery {
  path: string;
  body: Buffer;
  receivedAt: number;
}

/**
 * What the webhook receiver has accepted, per path (FlatFile Inc's `http-out` confirmations).
 * Bounded so a long-running service never grows without limit.
 */
export class WebhookInbox {
  readonly #deliveries: WebhookDelivery[] = [];
  readonly #max: number;

  constructor(max = 10_000) {
    this.#max = max;
  }

  record(path: string, body: Buffer, receivedAt: number): void {
    this.#deliveries.push({ path, body, receivedAt });
    if (this.#deliveries.length > this.#max) this.#deliveries.shift();
  }

  /** Deliveries to `path` at or after `since` (milliseconds). */
  since(path: string, since: number): WebhookDelivery[] {
    return this.#deliveries.filter((d) => d.path === path && d.receivedAt >= since);
  }
}
