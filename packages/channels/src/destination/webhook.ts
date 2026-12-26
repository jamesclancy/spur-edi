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
  close(): Promise<void>;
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
  return {
    async postJson(url, body, timeoutMs, signal) {
      const parsed = URL.canParse(url) ? new URL(url) : undefined;
      const allowed = policy.enforce ? ['https:'] : ['https:', 'http:'];
      if (parsed === undefined || !allowed.includes(parsed.protocol)) {
        throw new SpurError('CONFIG_INVALID', 'The webhook URL is not an allowed https URL');
      }
      let status: number;
      try {
        const response = await request(parsed, {
          method: 'POST',
          dispatcher,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          headersTimeout: timeoutMs,
          bodyTimeout: timeoutMs,
          signal:
            signal === undefined
              ? AbortSignal.timeout(timeoutMs)
              : AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]),
        });
        status = response.statusCode;
        // The answer is never read: it is the remote's text, not ours to keep or log.
        await response.body.dump();
      } catch (error) {
        throw transportError(error);
      }
      if (status < 200 || status > 299) {
        throw new SpurError('CHANNEL_REJECTED', 'The webhook refused the notification', {
          details: { status },
        });
      }
    },
    close: () => dispatcher.close(),
  };
}
