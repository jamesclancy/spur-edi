import { createHmac } from 'node:crypto';
import { SpurError } from '@spur/domain';
import { Agent, request } from 'undici';
import { ChannelFailure, toChannelError } from '../errors.ts';
import {
  type CheckedConnectorOptions,
  createCheckedConnector,
  type DestinationResolver,
} from './lookup.ts';
import { assertDestinationPolicy, type DestinationPolicy } from './policy.ts';

export interface WebhookClientOptions {
  /** Name resolution for the destination check; default the system resolver. Tests fake it. */
  resolve?: DestinationResolver;
  /** Socket options of the client's own connector, such as a test CA. */
  connect?: CheckedConnectorOptions;
  /** Told the reason code of each refusal by the policy. Never the host or URL. */
  onRefused?: (reason: string) => void;
}

/** A JSON POST to a URL that a tenant gave, under the destination policy (REQ-SEC-012). */
export interface WebhookClient {
  /**
   * Resolves on a 2xx answer; otherwise a catalogue SpurError with a fixed message. `signal`
   * ends the request early, like the timeout.
   */
  postJson(url: string, body: unknown, timeoutMs: number, signal?: AbortSignal): Promise<void>;
  /**
   * POSTs `body`, already serialized JSON, with `headers` (REQ-SEC-017) and resolves to the HTTP
   * status of any answer, 3xx and 5xx included; at most `WEBHOOK_ANSWER_LIMIT_BYTES` of the answer
   * are read and none is kept. A request that got no answer rejects with a catalogue SpurError.
   */
  postSigned(
    url: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs: number,
  ): Promise<{ status: number }>;
  close(): Promise<void>;
}

/** REQ-SEC-017: at most 4 KiB of a webhook receiver's answer is read. */
export const WEBHOOK_ANSWER_LIMIT_BYTES = 4096;

/** The signing headers of an event webhook request (Q-962). */
export const WEBHOOK_HEADERS = {
  id: 'Spur-Webhook-Id',
  timestamp: 'Spur-Webhook-Timestamp',
  signature: 'Spur-Webhook-Signature',
} as const;

/** One signing secret: the subscription's secret as stored, used as the HMAC key's UTF-8 bytes. */
export type WebhookSigningSecret = string;

/** Q-962: hex HMAC-SHA256 of `<id>.<timestamp>.<body>` with `secret`. */
export function webhookSignature(
  secret: WebhookSigningSecret,
  id: string,
  timestamp: number,
  body: string,
): string {
  return createHmac('sha256', secret).update(`${id}.${timestamp}.${body}`).digest('hex');
}

/**
 * The three signing headers (Q-962): one `v1=` value per secret, newest first, joined by `, `.
 * `timestamp` is Unix seconds.
 */
export function webhookSignedHeaders(
  id: string,
  timestamp: number,
  body: string,
  secrets: readonly WebhookSigningSecret[],
): Record<string, string> {
  if (secrets.length === 0) throw new SpurError('INTERNAL', 'A webhook needs a signing secret');
  return {
    [WEBHOOK_HEADERS.id]: id,
    [WEBHOOK_HEADERS.timestamp]: String(timestamp),
    [WEBHOOK_HEADERS.signature]: secrets
      .map((secret) => `v1=${webhookSignature(secret, id, timestamp, body)}`)
      .join(', '),
  };
}

const TIMEOUT_CODES = new Set([
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_CONNECT_TIMEOUT',
]);

function transportError(error: unknown): SpurError {
  const code = (error as { code?: unknown } | null)?.code;
  // An aborted request (the caller's deadline) is a remote that did not answer in time.
  const aborted =
    code === 'UND_ERR_ABORTED' || (error instanceof Error && error.name === 'AbortError');
  if ((typeof code === 'string' && TIMEOUT_CODES.has(code)) || aborted) {
    return toChannelError(new ChannelFailure('timeout'));
  }
  return toChannelError(error);
}

/**
 * The webhook client of tenant alerts (CR-042): every connection goes through the checked
 * connector, so the policy applies to the address the socket connects to, after name
 * resolution, and a name that resolved to a public address earlier but to a private one now is
 * refused (DNS rebinding). Under an enforced policy only `https` is allowed. Redirects are never
 * followed: undici's `request` has no redirect interceptor, and a 3xx is not a success. Errors
 * carry no URL, host or response body (REQ-CON-008).
 */
export function createWebhookClient(
  policy: DestinationPolicy,
  options: WebhookClientOptions = {},
): WebhookClient {
  assertDestinationPolicy(policy);
  const dispatcher = new Agent({
    connect: createCheckedConnector(policy, {
      ...(options.resolve === undefined ? {} : { resolve: options.resolve }),
      ...(options.onRefused === undefined ? {} : { onRefused: options.onRefused }),
      connect: options.connect ?? {},
    }),
  });
  const allowed = policy.enforce ? ['https:'] : ['https:', 'http:'];
  /** One POST; resolves to the status. Reads at most `limit` bytes of the answer, keeps none. */
  async function post(
    url: string,
    body: string,
    headers: Record<string, string>,
    timeoutMs: number,
    limit: number,
    signal?: AbortSignal,
  ): Promise<number> {
    const parsed = URL.canParse(url) ? new URL(url) : undefined;
    if (parsed === undefined || !allowed.includes(parsed.protocol)) {
      throw new SpurError('CONFIG_INVALID', 'The webhook URL is not an allowed https URL');
    }
    try {
      const response = await request(parsed, {
        method: 'POST',
        dispatcher,
        headers: { ...headers, 'content-type': 'application/json' },
        body,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs,
        signal:
          signal === undefined
            ? AbortSignal.timeout(timeoutMs)
            : AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]),
      });
      // The answer is the remote's text, not ours to keep or log: drained up to `limit`, then
      // the connection is closed.
      await response.body.dump({ limit });
      return response.statusCode;
    } catch (error) {
      throw transportError(error);
    }
  }
  return {
    async postJson(url, body, timeoutMs, signal) {
      const status = await post(url, JSON.stringify(body), {}, timeoutMs, 128 * 1024, signal);
      if (status < 200 || status > 299) {
        throw new SpurError('CHANNEL_REJECTED', 'The webhook refused the notification', {
          details: { status },
        });
      }
    },
    async postSigned(url, body, headers, timeoutMs) {
      return { status: await post(url, body, headers, timeoutMs, WEBHOOK_ANSWER_LIMIT_BYTES) };
    },
    close: () => dispatcher.close(),
  };
}
