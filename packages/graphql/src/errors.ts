import { type ErrorCode, isSpurError } from '@spur/domain';
import { GraphQLError } from 'graphql';

/** The `extensions.code` values of REQ-API-004, plus BAD_USER_INPUT for query arguments (Q-075). */
export const API_ERROR_CODES = [
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'NOT_FOUND',
  'CONFLICT',
  'RATE_LIMITED',
  'INTERNAL',
  'BAD_USER_INPUT',
] as const;
export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

const HTTP_STATUS: Partial<Record<ApiErrorCode, number>> = {
  UNAUTHENTICATED: 401,
  FORBIDDEN: 403,
};

export const GENERIC_MESSAGE = 'Internal error';

/** A GraphQL error with one of the API codes; `http.status` is read by Yoga, never sent. */
export function apiError(code: ApiErrorCode, message: string): GraphQLError {
  const status = HTTP_STATUS[code];
  return new GraphQLError(message, {
    extensions: { code, ...(status === undefined ? {} : { http: { status } }) },
  });
}

export const unauthenticated = (message = 'Sign in again or use a valid API key') =>
  apiError('UNAUTHENTICATED', message);

export const forbidden = (message = 'Your role does not allow this action') =>
  apiError('FORBIDDEN', message);

/** The message of a request over its rate limit (REQ-API-014). */
export const RATE_LIMITED_MESSAGE = 'Too many requests; try again later';

/**
 * REQ-API-014 (WP-801): a request over its principal's limit. `extensions.retryAfterSeconds` is
 * a whole number of seconds from 1 to 60, the time to the next one-minute window. Yoga answers
 * HTTP 429 with the same value in `Retry-After`; `http` itself is never sent.
 */
export function rateLimited(retryAfterSeconds: number): GraphQLError {
  const seconds = Math.min(60, Math.max(1, Math.ceil(retryAfterSeconds)));
  return new GraphQLError(RATE_LIMITED_MESSAGE, {
    extensions: {
      code: 'RATE_LIMITED',
      retryAfterSeconds: seconds,
      http: { status: 429, headers: { 'Retry-After': String(seconds) } },
    },
  });
}

/** CR-041 section 5: the message of the MFA refusal. */
export const MFA_REQUIRED_MESSAGE =
  'This tenant requires multi-factor sign-in. Turn on MFA and sign in again.';

/**
 * CR-041 section 5: a user session without MFA in a tenant that requires it. FORBIDDEN, with
 * `extensions.reason` `MFA_REQUIRED`, so the console can tell it from a tenant not joined.
 */
export function mfaRequired(): GraphQLError {
  const error = forbidden(MFA_REQUIRED_MESSAGE);
  error.extensions.reason = 'MFA_REQUIRED';
  return error;
}

/** CR-094: `extensions.reason` of a payload field refused on an MCP request. */
export const MCP_PAYLOAD_ACCESS_OFF = 'MCP_PAYLOAD_ACCESS_OFF';

/** CR-094: the message of that refusal; it names the setting, never the payload. */
export const MCP_PAYLOAD_ACCESS_OFF_MESSAGE =
  'MCP payload access is off for this tenant. An admin can turn it on in the tenant security settings.';

/**
 * CR-094, REQ-MCP-010: a payload field asked for on an MCP request while the tenant's
 * `mcpPayloadAccess` setting is off. FORBIDDEN, with `extensions.reason` `MCP_PAYLOAD_ACCESS_OFF`.
 */
export function mcpPayloadAccessOff(): GraphQLError {
  const error = forbidden(MCP_PAYLOAD_ACCESS_OFF_MESSAGE);
  error.extensions.reason = MCP_PAYLOAD_ACCESS_OFF;
  return error;
}

/** CR-094: the message of `setTenantMcpPayloadAccess` refused on an MCP request. */
export const MCP_SETTING_CHANGE_MESSAGE =
  'MCP payload access can only be changed in the console, not through an MCP request.';

/**
 * Q-957, CR-094: `setTenantMcpPayloadAccess` on an MCP request. FORBIDDEN, so an assistant can
 * never turn on (or off) its own payload access and skip the console's confirmation.
 */
export function mcpSettingChangeRefused(): GraphQLError {
  return forbidden(MCP_SETTING_CHANGE_MESSAGE);
}

/** Q-075: catalogue codes to API codes; every other code is INTERNAL. */
export function apiCodeOf(code: ErrorCode): ApiErrorCode {
  if (code === 'NOT_FOUND') return 'NOT_FOUND';
  if (code === 'CONFLICT' || code === 'ILLEGAL_TRANSITION') return 'CONFLICT';
  return 'INTERNAL';
}

/**
 * Yoga's `maskedErrors.maskError` (REQ-API-004): keeps GraphQL errors that carry an API code
 * and errors from parsing and validation, maps a thrown SpurError per Q-075, and turns
 * everything else into INTERNAL with a generic message. No stack or internal message is sent.
 */
export function maskError(error: unknown): GraphQLError {
  const outer = error instanceof GraphQLError ? error : null;
  // graphql-js wraps a resolver's throw; follow originalError to what was thrown.
  let cause: unknown = outer?.originalError ?? error;
  while (cause instanceof GraphQLError && cause.originalError) cause = cause.originalError;
  const where = outer ? { nodes: outer.nodes, path: outer.path } : {};

  if (isSpurError(cause)) {
    const code = apiCodeOf(cause.code);
    const message = code === 'INTERNAL' ? GENERIC_MESSAGE : cause.message;
    return new GraphQLError(message, { ...where, extensions: { code } });
  }
  // A GraphQLError our code threw on purpose (API codes, argument errors), or a parse or
  // validation error: its message is meant for the client.
  if (cause instanceof GraphQLError) return outer ?? cause;
  return new GraphQLError(GENERIC_MESSAGE, { ...where, extensions: { code: 'INTERNAL' } });
}
