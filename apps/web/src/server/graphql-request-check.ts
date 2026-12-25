/**
 * The same-origin GraphQL route's request check (R-06): a request from another origin, or with no
 * Origin, gets 403; a body that is not JSON gets 415. proxy.ts runs it before the session is read
 * or refreshed, and the route handler runs it again. The answers keep the route's GraphQL error
 * shape and never echo the request's values. 415 uses BAD_USER_INPUT, the code the route gives
 * every other malformed request; the GraphQL error codes have no media-type entry.
 */

/** `application/json`, with or without parameters such as `charset`. */
const isJson = (contentType: string | null) =>
  contentType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';

const refuse = (status: 403 | 415, message: string, code: string) =>
  Response.json({ errors: [{ message, extensions: { code } }] }, { status });

/** The refusal for a request that fails the check, or null when it passes. */
export function checkGraphQLRequest(headers: Headers, appOrigin: string): Response | null {
  if (headers.get('origin') !== appOrigin) {
    return refuse(403, 'Cross-origin request refused', 'FORBIDDEN');
  }
  if (!isJson(headers.get('content-type'))) {
    return refuse(415, 'Content-Type must be application/json', 'BAD_USER_INPUT');
  }
  return null;
}
