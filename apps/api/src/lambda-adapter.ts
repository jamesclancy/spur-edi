import { createHash, timingSafeEqual } from 'node:crypto';
import { SpurError } from '@spur/domain';
import { z } from 'zod';

/** The parts of an API Gateway HTTP API (payload format 2.0) event the adapter reads. */
export interface HttpApiEventV2 {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: {
    domainName?: string;
    http: { method: string };
    /** Set by API Gateway only on a custom domain with mutual TLS, from the verified handshake. */
    authentication?: { clientCert?: { subjectDN?: string } };
  };
}

export interface HttpApiResultV2 {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

type FetchHandler = (request: Request) => Response | Promise<Response>;

/** Builds the Fetch `Request` an HTTP API v2 event describes. */
export function toRequest(event: HttpApiEventV2): Request {
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const host = event.requestContext.domainName ?? 'localhost';
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value);
  }
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  const method = event.requestContext.http.method.toUpperCase();
  const hasBody = event.body !== undefined && method !== 'GET' && method !== 'HEAD';
  return new Request(`https://${host}${event.rawPath}${query}`, {
    method,
    headers,
    ...(hasBody
      ? { body: event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64') : event.body }
      : {}),
  });
}

/** Converts a Fetch `Response` to the HTTP API v2 result shape (text bodies only). */
export async function toResult(response: Response): Promise<HttpApiResultV2> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 ? { cookies } : {}),
    body: await response.text(),
    isBase64Encoded: false,
  };
}

/** A Lambda handler around a Fetch handler such as the Yoga instance (REQ-ARC-005). */
export function lambdaHandler(handler: FetchHandler) {
  return async (event: HttpApiEventV2): Promise<HttpApiResultV2> =>
    toResult(await handler(toRequest(event)));
}

/**
 * The header CloudFront adds to every request it forwards to the HTTP API (Q-694). Requests
 * without it went around CloudFront and its WAF, and are refused.
 */
export const ORIGIN_SECRET_HEADER = 'x-spur-origin-secret';

/**
 * The header the console server adds to its API calls; only the API web ACL reads it (its per-IP
 * rule leaves console traffic out). Removed with the origin header, so the app never sees either.
 */
export const CONSOLE_MARKER_HEADER = 'x-spur-console';

const EDGE_HEADERS = new Set([ORIGIN_SECRET_HEADER, CONSOLE_MARKER_HEADER]);

const digest = (value: string) => createHash('sha256').update(value).digest();

/** The header's value, whatever its case. */
function headerOf(event: HttpApiEventV2, name: string): string | undefined {
  for (const [key, value] of Object.entries(event.headers ?? {})) {
    if (key.toLowerCase() === name) return value;
  }
  return undefined;
}

/** True when the event carries the origin secret; compared in constant time. */
export function hasOriginSecret(event: HttpApiEventV2, expected: string): boolean {
  const given = headerOf(event, ORIGIN_SECRET_HEADER);
  return given !== undefined && timingSafeEqual(digest(given), digest(expected));
}

/** The verified client certificate subject of a request on the mTLS domain (REQ-CH-008). */
export function clientIdentityOf(event: HttpApiEventV2): string | undefined {
  const subject = event.requestContext.authentication?.clientCert?.subjectDN;
  return subject === undefined || subject === '' ? undefined : subject;
}

const plainResult = (statusCode: number, message: string): HttpApiResultV2 => ({
  statusCode,
  headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  body: JSON.stringify({ message }),
  isBase64Encoded: false,
});

export interface OriginGuardOptions {
  /** The expected header value; called per request, so it should cache. */
  secret: () => Promise<string>;
  /** Requests the check does not cover: those that mutual TLS authenticated (Q-694 point 2). */
  exempt?: (event: HttpApiEventV2) => boolean;
  /** Told the failure's code when the secret cannot be read; never its message. */
  onUnavailable?: (code: string) => void;
}

/**
 * Refuses, with 403, every request without the CloudFront origin secret (WP-603 AC6, Q-694), and
 * removes the header from the rest so it never reaches the application. While the secret cannot be
 * read the answer is 503 and the next request tries again. The console marker goes too.
 */
export function requireOrigin(
  handler: (event: HttpApiEventV2) => Promise<HttpApiResultV2>,
  options: OriginGuardOptions,
): (event: HttpApiEventV2) => Promise<HttpApiResultV2> {
  return async (event) => {
    if (options.exempt?.(event) !== true) {
      let expected: string;
      try {
        expected = await options.secret();
      } catch (error) {
        options.onUnavailable?.(
          error instanceof SpurError ? error.code : ((error as Error)?.name ?? 'unknown'),
        );
        return plainResult(503, 'Service unavailable');
      }
      if (!hasOriginSecret(event, expected)) return plainResult(403, 'Forbidden');
    }
    const headers = Object.fromEntries(
      Object.entries(event.headers ?? {}).filter(([name]) => !EDGE_HEADERS.has(name.toLowerCase())),
    );
    return handler({ ...event, headers });
  };
}

const originEnvSchema = z.object({
  /** The secret CloudFront sends as the origin header (`spur/<env>/edge/origin`). */
  SPUR_ORIGIN_SECRET_ARN: z.string().regex(/^arn:aws[a-z-]*:secretsmanager:/, 'Not a secret ARN'),
  /** Lambda sets it; the Parameters and Secrets extension accepts only callers presenting it. */
  AWS_SESSION_TOKEN: z.string().min(1),
  PARAMETERS_SECRETS_EXTENSION_HTTP_PORT: z.coerce.number().int().min(1).max(65_535).default(2773),
});

/**
 * Reads the origin secret through the Parameters and Secrets Lambda Extension's local endpoint
 * (no AWS SDK here), once per container; a failed read is not kept. The value is never logged.
 */
export function originSecretFromEnv(
  source: Record<string, string | undefined>,
  doFetch: typeof fetch = fetch,
): () => Promise<string> {
  const parsed = originEnvSchema.safeParse(source);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((issue) => issue.path.join('.'));
    throw new SpurError('CONFIG_INVALID', `Invalid origin check settings: ${fields.join(', ')}`, {
      details: { fields },
    });
  }
  const env = parsed.data;
  const url = `http://localhost:${env.PARAMETERS_SECRETS_EXTENSION_HTTP_PORT}/secretsmanager/get?secretId=${encodeURIComponent(env.SPUR_ORIGIN_SECRET_ARN)}`;
  let current: Promise<string> | undefined;
  const read = async (): Promise<string> => {
    const response = await doFetch(url, {
      headers: { 'X-Aws-Parameters-Secrets-Token': env.AWS_SESSION_TOKEN },
    });
    const answer = z
      .object({ SecretString: z.string().min(16) })
      .safeParse(response.ok ? await response.json().catch(() => null) : null);
    if (!answer.success) {
      throw new SpurError('INTERNAL', 'Could not read the origin secret', {
        details: { status: response.status },
      });
    }
    return answer.data.SecretString;
  };
  return () => {
    if (current === undefined) {
      const reading = read();
      current = reading;
      reading.catch(() => {
        if (current === reading) current = undefined;
      });
    }
    return current;
  };
}
