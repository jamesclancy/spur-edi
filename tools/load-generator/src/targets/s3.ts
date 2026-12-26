import { createHash, createHmac } from 'node:crypto';
import type { LoadTarget } from './types.ts';

// A minimal AWS Signature Version 4 PUT for the local S3-compatible twin, written from the public
// AWS SigV4 documentation. The AWS SDK lives only in packages/adapters-aws (AGENTS.md).

export interface S3TargetOptions {
  /** Endpoint of the S3 twin, for example `http://127.0.0.1:7070`; path-style addressing. */
  endpoint: string;
  bucket: string;
  prefix: string;
  region: string;
  accessKeyId: string;
  secretAccessKey: string;
  /** The signing time; the CLI passes the system clock. */
  now: () => Date;
  fetch?: typeof fetch;
}

const hmac = (key: string | Buffer, data: string): Buffer =>
  createHmac('sha256', key).update(data).digest();
const sha256 = (data: string | Buffer): string => createHash('sha256').update(data).digest('hex');
const encode = (segment: string): string =>
  encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );

/** Signed headers for an S3 PUT of `body` to `url`. */
export function signS3Put(
  url: URL,
  body: Buffer,
  o: Omit<S3TargetOptions, 'bucket' | 'prefix' | 'endpoint' | 'fetch'>,
): Record<string, string> {
  const stamp = o
    .now()
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}/, '');
  const date = stamp.slice(0, 8);
  const payload = sha256(body);
  const headers: Record<string, string> = {
    host: url.host,
    'x-amz-content-sha256': payload,
    'x-amz-date': stamp,
  };
  const names = Object.keys(headers).sort();
  const canonical = [
    'PUT',
    url.pathname
      .split('/')
      .map((s) => encode(decodeURIComponent(s)))
      .join('/'),
    '',
    ...names.map((n) => `${n}:${headers[n]}`),
    '',
    names.join(';'),
    payload,
  ].join('\n');
  const scope = `${date}/${o.region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', stamp, scope, sha256(canonical)].join('\n');
  const key = hmac(
    hmac(hmac(hmac(`AWS4${o.secretAccessKey}`, date), o.region), 's3'),
    'aws4_request',
  );
  const signature = createHmac('sha256', key).update(toSign).digest('hex');
  return {
    ...headers,
    authorization: `AWS4-HMAC-SHA256 Credential=${o.accessKeyId}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`,
  };
}

/** The S3 twin: one signed PUT per file under the prefix (the `s3` channel's inbox). */
export function s3Target(o: S3TargetOptions): LoadTarget {
  const doFetch = o.fetch ?? fetch;
  return {
    async send(name, bytes) {
      const url = new URL(`${o.endpoint.replace(/\/+$/, '')}/${o.bucket}/${o.prefix}${name}`);
      const { host: _host, ...headers } = signS3Put(url, bytes, o);
      // A plain Uint8Array: the DOM body type (from the API's types) refuses a Buffer.
      const response = await doFetch(url, { method: 'PUT', headers, body: new Uint8Array(bytes) });
      await response.arrayBuffer().catch(() => undefined);
      if (response.status < 200 || response.status > 299)
        throw new Error(`S3 answered ${response.status}`);
    },
    close: async () => undefined,
  };
}
