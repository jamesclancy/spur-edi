import { SpurError } from '@spur/domain';

/** Name and HTTP status of an SDK failure. Never its message, which can echo request content. */
export function awsErrorInfo(error: unknown): { name: string; status?: number } {
  if (typeof error !== 'object' || error === null) return { name: typeof error };
  const { name, code, $metadata } = error as {
    name?: unknown;
    code?: unknown;
    $metadata?: { httpStatusCode?: unknown };
  };
  const status = $metadata?.httpStatusCode;
  return {
    // A network error is a plain Error whose errno code (ECONNREFUSED) says what happened.
    name: typeof code === 'string' && name === 'Error' ? code : String(name ?? 'unknown'),
    ...(typeof status === 'number' ? { status } : {}),
  };
}

/** Any other AWS failure as a retryable INTERNAL error that names the service and operation. */
export function awsFailure(
  service: string,
  operation: string,
  error: unknown,
  details: Record<string, unknown> = {},
): SpurError {
  if (error instanceof SpurError) return error;
  const { name, status } = awsErrorInfo(error);
  return new SpurError('INTERNAL', `${service} ${operation} failed: ${name}`, {
    details: { ...details, operation, errorName: name, statusCode: status ?? null },
  });
}

/** Error names AWS services use for a request the caller got wrong; a retry cannot succeed. */
const CALLER_ERRORS = new Set([
  'ValidationException',
  'InvalidParameterException',
  'InvalidParameterValueException',
  'InvalidRequestException',
  'BadRequestException',
  'MessageRejected',
  'MailFromDomainNotVerifiedException',
  'NotFoundException',
  'ResourceNotFoundException',
  'EncryptionFailure',
  'DecryptionFailure',
]);

/** Error names that say "slow down": some services answer them with HTTP 400. */
const RETRYABLE_ERRORS = new Set([
  'ThrottlingException',
  'Throttling',
  'TooManyRequestsException',
  'LimitExceededException',
  'RequestTimeout',
  'RequestTimeoutException',
]);

/** Error names for refused or missing credentials and permissions. */
const ACCESS_ERRORS = new Set([
  'AccessDenied',
  'AccessDeniedException',
  'UnrecognizedClientException',
  'InvalidSignatureException',
  'ExpiredTokenException',
  'CredentialsProviderError',
]);

/**
 * Q-019 classification for the WP-604 adapters, which concern no channel: a caller input error is
 * CONFIG_INVALID (not retryable); refused access is INTERNAL with a message that names neither the
 * request nor a value; throttling, 5xx and network errors are INTERNAL (retryable). The caller
 * handles `ResourceNotFoundException` itself where it means NOT_FOUND or a no-op.
 */
export function classifyAwsError(
  service: string,
  operation: string,
  error: unknown,
  details: Record<string, unknown> = {},
): SpurError {
  if (error instanceof SpurError) return error;
  const { name, status } = awsErrorInfo(error);
  const safe = { ...details, operation, errorName: name, statusCode: status ?? null };
  if (ACCESS_ERRORS.has(name) || status === 403) {
    return new SpurError('INTERNAL', `${service} ${operation} was not allowed`, { details: safe });
  }
  if (RETRYABLE_ERRORS.has(name) || status === 429) {
    return awsFailure(service, operation, error, details);
  }
  if (CALLER_ERRORS.has(name) || (status !== undefined && status >= 400 && status < 500)) {
    return new SpurError('CONFIG_INVALID', `${service} ${operation} was refused: ${name}`, {
      details: safe,
    });
  }
  return awsFailure(service, operation, error, details);
}
