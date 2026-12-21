import { createHash, createHmac } from 'node:crypto';

/**
 * Minimal AWS Signature Version 4 for the local stack probes, written from the public
 * AWS SigV4 documentation. It covers header signing and presigned query URLs, which is
 * all the probes need; the probes must not import `@aws-sdk/*` (WP-002).
 */
export interface SigningCredentials {
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  service: string;
}

export interface SignRequestInput {
  method: string;
  url: URL;
  /** Headers to sign; names are lowercased. `host` is added from the URL when missing. */
  headers?: Record<string, string>;
  body?: string | Uint8Array;
  credentials: SigningCredentials;
  now: Date;
  /** S3 needs the payload hash header; other services accept it too. */
  addContentSha256?: boolean;
}

export interface PresignInput {
  method: string;
  url: URL;
  credentials: SigningCredentials;
  now: Date;
  expiresSeconds: number;
}

export const EMPTY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
export const UNSIGNED_PAYLOAD = 'UNSIGNED-PAYLOAD';

const sha256Hex = (data: string | Uint8Array): string =>
  createHash('sha256').update(data).digest('hex');

const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data, 'utf8').digest();

/** RFC 3986 encoding as SigV4 requires: unreserved characters stay, everything else is %XX. */
export function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** `20130524T000000Z` */
export function amzDate(now: Date): string {
  return now
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
}

function canonicalUri(url: URL): string {
  const path = url.pathname === '' ? '/' : url.pathname;
  return path
    .split('/')
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join('/');
}

function canonicalQuery(params: URLSearchParams): string {
  return [...params.entries()]
    .map(([k, v]) => [encodeRfc3986(k), encodeRfc3986(v)] as const)
    .sort(([ak, av], [bk, bv]) => (ak === bk ? (av < bv ? -1 : 1) : ak < bk ? -1 : 1))
    .map(([k, v]) => `${k}=${v}`)
    .join('&');
}

function signingKey(credentials: SigningCredentials, date: string): Buffer {
  const kDate = hmac(`AWS4${credentials.secretAccessKey}`, date);
  const kRegion = hmac(kDate, credentials.region);
  const kService = hmac(kRegion, credentials.service);
  return hmac(kService, 'aws4_request');
}

function signature(
  credentials: SigningCredentials,
  timestamp: string,
  canonicalRequest: string,
): { scope: string; signature: string } {
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${credentials.region}/${credentials.service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', timestamp, scope, sha256Hex(canonicalRequest)].join(
    '\n',
  );
  const sig = createHmac('sha256', signingKey(credentials, date))
    .update(stringToSign, 'utf8')
    .digest('hex');
  return { scope, signature: sig };
}

/** Returns the headers to send: the input headers plus `host`, `x-amz-date` and `authorization`. */
export function signRequest(input: SignRequestInput): Record<string, string> {
  const timestamp = amzDate(input.now);
  const payloadHash = sha256Hex(input.body ?? '');
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(input.headers ?? {})) {
    headers[name.toLowerCase()] = value.trim();
  }
  headers.host ??= input.url.host;
  headers['x-amz-date'] = timestamp;
  if (input.addContentSha256) headers['x-amz-content-sha256'] = payloadHash;

  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(input.url),
    canonicalQuery(input.url.searchParams),
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join('\n');
  const { scope, signature: sig } = signature(input.credentials, timestamp, canonicalRequest);
  headers.authorization = `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${sig}`;
  return headers;
}

/** A presigned URL that signs only the `host` header, with an unsigned payload (S3 style). */
export function presignUrl(input: PresignInput): string {
  const timestamp = amzDate(input.now);
  const date = timestamp.slice(0, 8);
  const scope = `${date}/${input.credentials.region}/${input.credentials.service}/aws4_request`;
  const url = new URL(input.url.toString());
  url.searchParams.set('X-Amz-Algorithm', 'AWS4-HMAC-SHA256');
  url.searchParams.set('X-Amz-Credential', `${input.credentials.accessKeyId}/${scope}`);
  url.searchParams.set('X-Amz-Date', timestamp);
  url.searchParams.set('X-Amz-Expires', String(input.expiresSeconds));
  url.searchParams.set('X-Amz-SignedHeaders', 'host');
  const canonicalRequest = [
    input.method.toUpperCase(),
    canonicalUri(url),
    canonicalQuery(url.searchParams),
    `host:${url.host}\n`,
    'host',
    UNSIGNED_PAYLOAD,
  ].join('\n');
  const { signature: sig } = signature(input.credentials, timestamp, canonicalRequest);
  // Rebuild the query by hand so the encoding matches the canonical query exactly.
  url.search = `?${canonicalQuery(url.searchParams)}&X-Amz-Signature=${sig}`;
  return url.toString();
}
