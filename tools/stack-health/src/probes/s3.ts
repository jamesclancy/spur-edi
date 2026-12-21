import type { Clock } from '../clock.ts';
import { PAYLOAD_BUCKET, type StackConfig } from '../config.ts';
import type { Probe } from '../runner.ts';
import { presignUrl, signRequest } from '../sigv4.ts';
import { fetchOk } from './http.ts';

const PROBE_BODY = '0123456789abcdef';
const PROBE_KEY = 'stack-health/presign-probe.txt';
const META_KEY = 'stack-health/metadata-probe.txt';
const META_HEADER = 'x-amz-meta-spur-probe';

const escapeXml = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');

/**
 * The S3 server lists the payload bucket over signed HTTP, then proves the features
 * Q-012 requires: presigned PUT, presigned GET, ranged GET and user metadata (AC7).
 */
export function s3Probe(config: StackConfig, now: Clock): Probe {
  const base = `http://${config.host}:${config.ports.s3}`;
  const credentials = { ...config.aws, service: 's3' };

  const signed = (
    method: string,
    path: string,
    signal: AbortSignal,
    headers: Record<string, string> = {},
    body?: string,
  ): Promise<Response> => {
    const url = new URL(path, base);
    const { host: _host, ...sendHeaders } = signRequest({
      method,
      url,
      headers,
      ...(body === undefined ? {} : { body }),
      credentials,
      now: now(),
      addContentSha256: true,
    });
    return fetchOk(url, {
      method,
      headers: sendHeaders,
      signal,
      ...(body === undefined ? {} : { body }),
    });
  };
  const presigned = (method: string, path: string): string =>
    presignUrl({ method, url: new URL(path, base), credentials, now: now(), expiresSeconds: 300 });

  return {
    name: 's3',
    async check(signal) {
      const list = await (await signed('GET', '/', signal)).text();
      if (!list.includes(`<Name>${escapeXml(PAYLOAD_BUCKET)}</Name>`)) {
        throw new Error(`bucket ${PAYLOAD_BUCKET} is not listed`);
      }

      const objectPath = `/${PAYLOAD_BUCKET}/${PROBE_KEY}`;
      await fetchOk(presigned('PUT', objectPath), { method: 'PUT', body: PROBE_BODY, signal });
      const whole = await (await fetchOk(presigned('GET', objectPath), { signal })).text();
      if (whole !== PROBE_BODY) throw new Error('presigned GET returned different bytes');

      const ranged = await fetchOk(presigned('GET', objectPath), {
        headers: { range: 'bytes=4-7' },
        signal,
      });
      const part = await ranged.text();
      if (ranged.status !== 206 || part !== PROBE_BODY.slice(4, 8)) {
        throw new Error(`ranged GET returned HTTP ${ranged.status} with ${JSON.stringify(part)}`);
      }

      const metaPath = `/${PAYLOAD_BUCKET}/${META_KEY}`;
      await signed('PUT', metaPath, signal, { [META_HEADER]: 'ok' }, PROBE_BODY);
      const head = await signed('HEAD', metaPath, signal);
      if (head.headers.get(META_HEADER) !== 'ok') throw new Error('user metadata was not stored');

      await signed('DELETE', objectPath, signal);
      await signed('DELETE', metaPath, signal);
    },
  };
}
