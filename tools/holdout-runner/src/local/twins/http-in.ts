import { SystemClock } from '@spur/adapters-local';
import { API_KEY_HEADER, hmacSignature, SIGNATURE_HEADER, TIMESTAMP_HEADER } from '@spur/channels';
import type { Clock } from '@spur/ports';
import { z } from 'zod';
import { type DropAnswer, type HttpDropOptions, SetupError } from '../../target.ts';
import type { Fetch } from '../api.ts';
import {
  guardDriver,
  type TwinCallBounds,
  type TwinChannel,
  type TwinDriver,
  type TwinDriverContext,
  type TwinSecrets,
  twinError,
  twinSettings,
} from './driver.ts';

export interface HttpInTwinOptions {
  fetch?: Fetch;
  /** The clock the HMAC timestamp is read from (Q-052). Default the system clock. */
  clock?: Clock;
  /** WP-608j: the operation and close bounds of the driver's calls. */
  bounds?: TwinCallBounds;
}

const settingsSchema = z.looseObject({
  auth: z.enum(['apiKey', 'hmac']),
  allowedContentTypes: z.array(z.string().min(1)).optional(),
});

/** The secret field each `auth` kind reads from the manifest (WP-405 `httpInSecretFields`). */
const SECRET_FIELD = { apiKey: 'apiKey', hmac: 'hmacKey' } as const;

const DEFAULT_CONTENT_TYPE = 'application/octet-stream';

/** The route's `202` answer (WP-405): the artifact id only is read. */
const answerSchema = z.looseObject({ artifactId: z.string().min(1) });

/** A credential that cannot match `secret`: the secret with one more character (CR-037 section 8). */
const wrongOf = (secret: string): string => `${secret}~`;

/**
 * The `http-in` twin (WP-314d): the scenario's own API route `POST /inbound/{tenant}/{channel}`,
 * called as the partner would call it, with the channel's API key or a fresh HMAC signature over
 * `<timestamp>.<raw body>` (REQ-CH-008, REQ-SEC-006, Q-052). Not an outbound type, so it has no
 * listing; the route is per tenant, so its claim is the scenario's own.
 */
export function createHttpInDriver(
  context: Partial<TwinDriverContext> = {},
  options: HttpInTwinOptions = {},
): TwinDriver {
  const fetchFn = options.fetch ?? fetch;
  const clock = options.clock ?? new SystemClock();

  const secretOf = (channel: TwinChannel, secrets: TwinSecrets) => {
    const s = twinSettings(channel, settingsSchema);
    const secret = secrets[SECRET_FIELD[s.auth]];
    if (secret === undefined || secret === '') {
      throw twinError(channel, 'the manifest has no secret for the twin');
    }
    return { s, secret };
  };

  const tenantOf = (channel: TwinChannel): string => {
    if (context.tenantId === undefined) throw twinError(channel, 'the stack has no API route');
    return context.tenantId;
  };
  const routeOf = (channel: TwinChannel): { tenantId: string; apiBase: string } => {
    const tenantId = tenantOf(channel);
    if (context.apiBase === undefined) throw twinError(channel, 'the stack has no API route');
    return { tenantId, apiBase: context.apiBase };
  };

  /**
   * Posts the bytes as the partner would, with the step's `http` options (CR-037 section 8), and
   * returns the route's answer whatever its status.
   */
  async function send(
    channel: TwinChannel,
    secrets: TwinSecrets,
    name: string,
    bytes: Uint8Array,
    http: HttpDropOptions = {},
  ): Promise<DropAnswer> {
    const { s, secret } = secretOf(channel, secrets);
    const { tenantId, apiBase } = routeOf(channel);
    const url = new URL(
      `/inbound/${encodeURIComponent(tenantId)}/${encodeURIComponent(channel.id)}`,
      new URL(apiBase).origin,
    );
    url.searchParams.set('filename', name);
    // SPEC-Q-490: a channel that lists content types gets its first one; otherwise the CR-037
    // section 8 default. A step's own headers come after, names compared case-insensitively.
    const headers: Record<string, string> = {
      'content-type': s.allowedContentTypes?.[0] ?? DEFAULT_CONTENT_TYPE,
    };
    for (const [header, value] of Object.entries(http.headers ?? {})) {
      headers[header.toLowerCase()] = value;
    }
    if (http.idempotencyKey !== undefined) headers['idempotency-key'] = http.idempotencyKey;
    const auth = http.auth ?? 'secret';
    if (auth !== 'none') {
      const key = auth === 'wrong' ? wrongOf(secret) : secret;
      if (s.auth === 'apiKey') {
        headers[API_KEY_HEADER] = key;
      } else {
        // Signed just before the request, so it lies well within the 5-minute window.
        const timestamp = String(Math.floor(clock.now().getTime() / 1000));
        headers[TIMESTAMP_HEADER] = timestamp;
        headers[SIGNATURE_HEADER] = hmacSignature(key, timestamp, bytes);
      }
    }
    let status: number;
    let artifactId: string | undefined;
    try {
      const response = await fetchFn(url.toString(), {
        method: 'POST',
        headers,
        body: Buffer.from(bytes),
      });
      status = response.status;
      // The answer's body is read for its artifact id only: it is never reported.
      const body: unknown = await response.json().catch(() => undefined);
      if (status === 202) artifactId = answerSchema.safeParse(body).data?.artifactId;
    } catch {
      throw twinError(channel, 'the http-in route could not be reached');
    }
    return { status, artifactId };
  }

  const driver: TwinDriver = {
    needsSecret: true,
    claimKey: (channel) => `http-in:${tenantOf(channel)}/${channel.id}`,
    async prepare(channel, secrets) {
      secretOf(channel, secrets);
      routeOf(channel);
    },
    async drop(channel, secrets, name, bytes) {
      const { status } = await send(channel, secrets, name, bytes);
      if (status !== 202) {
        // The status only: never the key, the signature, a header or the body (AC3, AC5).
        throw new SetupError(`http-in drop on channel ${channel.code} answered ${status}`);
      }
    },
    send,
    async list(channel) {
      throw twinError(channel, 'http-in is not an outbound type');
    },
    async clean() {},
    async close() {},
  };
  return guardDriver(driver, options.bounds);
}
