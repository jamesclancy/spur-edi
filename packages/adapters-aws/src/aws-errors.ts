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
