import { describe, expect, it } from 'vitest';
import { amzDate, EMPTY_SHA256, encodeRfc3986, presignUrl, signRequest } from '../src/sigv4.ts';

// Example values from the public AWS Signature Version 4 documentation for S3.
const credentials = {
  accessKeyId: 'AKIAIOSFODNN7EXAMPLE',
  secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  region: 'us-east-1',
  service: 's3',
};
const now = new Date('2013-05-24T00:00:00Z');

describe('sigv4', () => {
  it('AC7 signs an S3 ranged GET like the AWS documentation example', () => {
    const headers = signRequest({
      method: 'GET',
      url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
      headers: { Range: 'bytes=0-9' },
      credentials,
      now,
      addContentSha256: true,
    });
    expect(headers['x-amz-content-sha256']).toBe(EMPTY_SHA256);
    expect(headers['x-amz-date']).toBe('20130524T000000Z');
    expect(headers.authorization).toBe(
      'AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, ' +
        'SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, ' +
        'Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41',
    );
  });

  it('AC7 presigns an S3 GET like the AWS documentation example', () => {
    const url = new URL(
      presignUrl({
        method: 'GET',
        url: new URL('https://examplebucket.s3.amazonaws.com/test.txt'),
        credentials,
        now,
        expiresSeconds: 86_400,
      }),
    );
    expect(url.searchParams.get('X-Amz-Credential')).toBe(
      'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request',
    );
    expect(url.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(url.searchParams.get('X-Amz-Signature')).toBe(
      'aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404',
    );
  });

  it('encodes reserved characters the RFC 3986 way and formats the date', () => {
    expect(encodeRfc3986("a b!*'()/~")).toBe('a%20b%21%2A%27%28%29%2F~');
    expect(amzDate(new Date('2026-12-21T10:11:12.345Z'))).toBe('20261221T101112Z');
  });

  it('signs query parameters in sorted order and hashes the body', () => {
    const a = signRequest({
      method: 'POST',
      url: new URL('http://127.0.0.1:9324/?b=2&a=1'),
      body: '{}',
      credentials: { ...credentials, service: 'sqs' },
      now,
    });
    const b = signRequest({
      method: 'POST',
      url: new URL('http://127.0.0.1:9324/?a=1&b=2'),
      body: '{}',
      credentials: { ...credentials, service: 'sqs' },
      now,
    });
    expect(a.authorization).toBe(b.authorization);
    expect(a.host).toBe('127.0.0.1:9324');
    expect(a['x-amz-content-sha256']).toBeUndefined();
  });
});
