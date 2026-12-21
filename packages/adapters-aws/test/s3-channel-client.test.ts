import { ChannelFailure, toChannelError } from '@spur/channels';
import { describe, expect, it } from 'vitest';
import { classifyS3Error, createAwsS3ClientFactory } from '../src/index.ts';

const sdkError = (name: string, status?: number) =>
  Object.assign(new Error(`${name} with details that must not leak`), {
    name,
    ...(status === undefined ? {} : { $metadata: { httpStatusCode: status } }),
  });

describe('s3 channel client error mapping (WP-402 AC7)', () => {
  it.each([
    ['InvalidAccessKeyId', 403],
    ['SignatureDoesNotMatch', 403],
    ['AccessDenied', 403],
    ['ExpiredToken', 400],
    ['Forbidden', 403],
  ])('REQ-CH-005 %s is CHANNEL_AUTH', (name, status) => {
    const mapped = classifyS3Error(sdkError(name, status), 'object');
    expect(mapped).toBeInstanceOf(ChannelFailure);
    expect(toChannelError(mapped)).toMatchObject({ code: 'CHANNEL_AUTH' });
    expect(toChannelError(mapped).message).not.toContain('must not leak');
  });

  it('REQ-CH-005 a missing bucket is CONFIG_INVALID, a missing key NOT_FOUND', () => {
    expect(classifyS3Error(sdkError('NoSuchBucket', 404), 'object')).toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(classifyS3Error(sdkError('NotFound', 404), 'bucket')).toMatchObject({
      code: 'CONFIG_INVALID',
    });
    expect(classifyS3Error(sdkError('NoSuchKey', 404), 'object')).toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(classifyS3Error(sdkError('NotFound', 404), 'object')).toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('REQ-CH-005 server errors are CHANNEL_UNREACHABLE; network errors keep their errno code', () => {
    expect(toChannelError(classifyS3Error(sdkError('InternalError', 500), 'object'))).toMatchObject(
      {
        code: 'CHANNEL_UNREACHABLE',
      },
    );
    const refused = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
    expect(classifyS3Error(refused, 'bucket')).toBe(refused);
    expect(toChannelError(classifyS3Error(refused, 'bucket'))).toMatchObject({
      code: 'CHANNEL_UNREACHABLE',
    });
    expect(classifyS3Error('text', 'bucket')).toBe('text');
    const other = sdkError('SomethingElse', 400);
    expect(classifyS3Error(other, 'object')).toBe(other);
  });

  it('REQ-CH-005 the factory reuses one client per connection config', () => {
    const factory = createAwsS3ClientFactory();
    const config = { region: 'us-east-1', forcePathStyle: false };
    const a = factory(config);
    expect(factory({ ...config })).toBe(a);
    expect(factory({ ...config, endpoint: 'http://127.0.0.1:1', forcePathStyle: true })).not.toBe(
      a,
    );
    factory.destroy();
  });
});
