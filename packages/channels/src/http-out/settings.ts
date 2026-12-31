import { idSchema } from '@spur/domain';
import { z } from 'zod';
import { commonOutboundShape } from '../common-settings.ts';
import {
  type DestinationPolicy,
  type DestinationPurpose,
  literalAddressIssue,
} from '../destination/index.ts';
import type { SecretField } from '../types.ts';

export const HTTP_OUT_TYPE = 'http-out';

const httpUrl = z.url({ protocol: /^https?$/ }).refine((u) => {
  // Zod runs this refinement even when z.url() failed; that failure is already reported.
  if (!URL.canParse(u)) return true;
  const url = new URL(u);
  return url.username === '' && url.password === '';
}, 'Credentials belong in the channel secret, not the URL');

const HEADER_NAME = /^[A-Za-z0-9!#$%&'*+.^_`|~-]{1,100}$/;
/** Headers the adapter sets itself or that carry credentials (secret fields only, REQ-CH-004). */
const RESERVED_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'content-length',
  'content-type',
  'content-disposition',
  'host',
  'transfer-encoding',
  'connection',
  'cookie',
]);

const headersSchema = z
  .record(
    z.string().regex(HEADER_NAME),
    z
      .string()
      .max(2000)
      .regex(/^[\t\x20-\x7e]*$/),
  )
  .refine((h) => Object.keys(h).length <= 50, 'At most 50 extra headers')
  .refine(
    (h) => Object.keys(h).every((k) => !RESERVED_HEADERS.has(k.toLowerCase())),
    'Reserved header; use the auth setting or contentType instead',
  );

const authKind = <K extends string>(kind: K, description: string) =>
  z.literal(kind).describe(description);

export const httpOutAuthSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: authKind('none', 'No authentication.') }),
  z.strictObject({
    kind: authKind('basic', 'Basic auth with the username and password secrets.'),
  }),
  z.strictObject({ kind: authKind('bearer', 'A bearer token from the token secret.') }),
  z.strictObject({
    kind: authKind(
      'oauth2ClientCredentials',
      'OAuth2 client credentials: a token is fetched from authUrl with the clientId and clientSecret secrets.',
    ),
    // The OAuth2 token endpoint. Named `authUrl` because settings keys containing "token" are
    // treated as secrets (REQ-DB-006).
    authUrl: httpUrl.describe(
      'URL of the OAuth2 token endpoint. Must be https under runtime aws; no credentials in the URL.',
    ),
    scopes: z
      .array(z.string().regex(/^[\x21\x23-\x5b\x5d-\x7e]+$/))
      .max(50)
      .default([])
      .describe('OAuth2 scopes asked for with the token, up to 50. Default none.'),
  }),
]);
export type HttpOutAuth = z.infer<typeof httpOutAuthSchema>;

/** `http-out` settings (REQ-CH-009). Default success codes: 200 to 299. */
export const httpOutSettingsSchema = z
  .strictObject({
    ...commonOutboundShape,
    url: httpUrl.describe(
      'Partner URL each file is sent to. Must be https under runtime aws; no credentials in the URL. Redirects are not followed.',
    ),
    method: z
      .enum(['POST', 'PUT'])
      .default('POST')
      .describe('HTTP method: POST or PUT. Default POST.'),
    headers: headersSchema
      .default({})
      .describe(
        'Extra request headers by name, up to 50. Authorization, Content-Type and other headers the channel sets itself are refused.',
      ),
    contentType: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[\x20-\x7e]+$/)
      .default('application/octet-stream')
      .describe('Content-Type header of each request. Default application/octet-stream.'),
    successCodes: z
      .array(z.number().int().min(100).max(599))
      .min(1)
      .max(100)
      .optional()
      .describe('HTTP status codes that count as delivered. Unset means 200 to 299.'),
    timeoutSeconds: z
      .number()
      .int()
      .positive()
      .max(600)
      .default(30)
      .describe('Seconds to wait for each response. Default 30, at most 600.'),
    /** Retries within one send for connection errors, 429 and 5xx. */
    maxRetries: z
      .number()
      .int()
      .nonnegative()
      .max(10)
      .default(3)
      .describe(
        'Retries within one send after a connection error, a 429 or a 5xx response. Default 3, at most 10.',
      ),
    retryDelaySeconds: z
      .number()
      .nonnegative()
      .max(300)
      .default(2)
      .describe('Seconds to wait before the first retry. Default 2, at most 300.'),
    auth: httpOutAuthSchema
      .default({ kind: 'none' })
      .describe(
        'How Spur authenticates: none, basic, bearer or OAuth2 client credentials. The credentials are secret fields. Default none.',
      ),
    /** Store the response body as an inbound artifact (synchronous acknowledgements). */
    storeResponse: z
      .boolean()
      .default(false)
      .describe(
        'Store the response body as an inbound file, for a partner that answers with a synchronous acknowledgement. Default off.',
      ),
    /** The inbound channel stored responses are attributed to; required with storeResponse. */
    responseChannelId: idSchema
      .optional()
      .describe(
        'The inbound channel a stored response is received on. Required when the response is stored.',
      ),
    /** What the connection test does: a HEAD or OPTIONS probe of `url`, or a token fetch. */
    testProbe: z
      .enum(['HEAD', 'OPTIONS', 'token'])
      .default('HEAD')
      .describe(
        'What the connection test sends: a HEAD or OPTIONS request to the URL, or an OAuth2 token fetch. Default HEAD.',
      ),
  })
  .superRefine((s, ctx) => {
    if (s.storeResponse && s.responseChannelId === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['responseChannelId'],
        message: 'responseChannelId is required with storeResponse',
      });
    }
    if (s.testProbe === 'token' && s.auth.kind !== 'oauth2ClientCredentials') {
      ctx.addIssue({
        code: 'custom',
        path: ['testProbe'],
        message: 'A token probe needs oauth2ClientCredentials auth',
      });
    }
  });
export type HttpOutSettings = z.infer<typeof httpOutSettingsSchema>;

/** One settings field the destination policy refuses: its path and a fixed message. */
export interface DestinationSettingsIssue {
  path: readonly (string | number)[];
  message: string;
  /** `scheme` for `http://` under an enforced policy; `address` for a refused literal IP. */
  kind: 'scheme' | 'address';
}

/**
 * What the destination policy says about `url` and `authUrl` (REQ-CH-009 as amended,
 * REQ-SEC-004, CR-038 sections 3 and 4): with `enforce` on both must be `https`, and a literal
 * IP address the policy refuses is a field error. Host names pass; the connect-time check is
 * the control.
 */
export function httpOutDestinationIssues(
  policy: DestinationPolicy,
  settings: Pick<HttpOutSettings, 'url' | 'auth'>,
  purpose: DestinationPurpose = 'channel',
): DestinationSettingsIssue[] {
  if (!policy.enforce) return [];
  const urls: [readonly (string | number)[], string][] = [[['url'], settings.url]];
  if (settings.auth.kind === 'oauth2ClientCredentials') {
    urls.push([['auth', 'authUrl'], settings.auth.authUrl]);
  }
  const issues: DestinationSettingsIssue[] = [];
  for (const [path, value] of urls) {
    // A value that is not a URL, or not http(s), is already reported by the base schema.
    if (!URL.canParse(value)) continue;
    const url = new URL(value);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
    if (url.protocol === 'http:') {
      issues.push({ path, kind: 'scheme', message: 'Use https: http:// is not allowed here' });
      continue;
    }
    const message = literalAddressIssue(policy, url.hostname, purpose);
    if (message !== undefined) issues.push({ path, kind: 'address', message });
  }
  return issues;
}

/** `http-out` settings under a destination policy: the save-time schema of the adapter. */
export function httpOutSettingsSchemaFor(policy: DestinationPolicy) {
  return httpOutSettingsSchema.superRefine((s, ctx) => {
    for (const issue of httpOutDestinationIssues(policy, s)) {
      ctx.addIssue({ code: 'custom', path: [...issue.path], message: issue.message });
    }
  });
}

/** Secret fields per auth kind: username/password, token, clientId/clientSecret (REQ-CH-004). */
export const httpOutSecretFields: readonly SecretField[] = [
  { name: 'username', required: false, description: 'Basic auth user name' },
  { name: 'password', required: false, description: 'Basic auth password' },
  { name: 'token', required: false, description: 'Bearer token' },
  { name: 'clientId', required: false, description: 'OAuth2 client id' },
  { name: 'clientSecret', required: false, description: 'OAuth2 client secret' },
];

/** Secret fields the auth kind needs. */
export const REQUIRED_SECRETS: Record<HttpOutAuth['kind'], readonly string[]> = {
  none: [],
  basic: ['username', 'password'],
  bearer: ['token'],
  oauth2ClientCredentials: ['clientId', 'clientSecret'],
};

export const isSuccess = (settings: Pick<HttpOutSettings, 'successCodes'>, status: number) =>
  settings.successCodes === undefined
    ? status >= 200 && status <= 299
    : settings.successCodes.includes(status);
