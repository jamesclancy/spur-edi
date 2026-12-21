import { ChannelFailure } from '@spur/channels';
import { SpurError } from '@spur/domain';

/** Error names S3 and STS use for credentials that are refused or not allowed. */
const AUTH_ERRORS = new Set([
  'AccessDenied',
  'AllAccessDisabled',
  'ExpiredToken',
  'InvalidAccessKeyId',
  'InvalidToken',
  'SignatureDoesNotMatch',
  'TokenRefreshRequired',
  'CredentialsProviderError',
]);

interface SdkErrorLike {
  name?: unknown;
  $metadata?: { httpStatusCode?: unknown };
}

/**
 * Classifies an SDK failure for `toChannelError`: refused credentials become an `auth` failure,
 * a missing bucket CONFIG_INVALID, a missing key NOT_FOUND, a server error a `connect` failure.
 * Network errors keep their Node errno code and pass through. Never keeps the SDK's message.
 */
export function classifyS3Error(error: unknown, op: 'bucket' | 'object'): unknown {
  if (typeof error !== 'object' || error === null) return error;
  const { name, $metadata } = error as SdkErrorLike;
  const status = $metadata?.httpStatusCode;
  if ((typeof name === 'string' && AUTH_ERRORS.has(name)) || status === 403) {
    return new ChannelFailure('auth');
  }
  if (name === 'NoSuchBucket' || (op === 'bucket' && (status === 404 || name === 'NotFound'))) {
    return new SpurError('CONFIG_INVALID', 'The s3 bucket does not exist');
  }
  if (name === 'NoSuchKey' || name === 'NotFound' || status === 404) {
    return new SpurError('NOT_FOUND', 'The s3 object does not exist');
  }
  if (typeof status === 'number' && status >= 500) return new ChannelFailure('connect');
  return error;
}
