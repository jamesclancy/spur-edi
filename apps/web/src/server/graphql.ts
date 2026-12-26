import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { redirect } from 'next/navigation';
import { cache } from 'react';
import { type Document, readResponse, requestBody, TENANT_SLUG } from '../lib/graphql';
import { ShellMeQuery } from '../lib/me-query';
import { webEnv } from './env';
import { consoleMarkerHeaders } from './secrets';
import { isSignedIn, type SessionData, sessionOptions } from './session';

/** The session's access token; signs the user in again when there is none. */
export async function accessToken(returnTo = '/'): Promise<string> {
  const session = await getIronSession<SessionData>(await cookies(), sessionOptions());
  if (!isSignedIn(session)) redirect(`/auth/login?returnTo=${encodeURIComponent(returnTo)}`);
  return session.accessToken;
}

/**
 * Sends one typed document to the API from a server component, with the user's bearer token and
 * the tenant in `x-spur-tenant` (REQ-WEB-001, Q-070). proxy.ts has already refreshed the token.
 */
export async function serverQuery<R, V>(
  doc: Document<R, V>,
  variables?: V,
  options: { tenant?: string } = {},
): Promise<R> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${await accessToken(options.tenant ? `/t/${options.tenant}` : '/')}`,
    'content-type': 'application/json',
    // Kept off the API web ACL's per-IP budget, which the console's own web ACL replaces.
    ...consoleMarkerHeaders(),
  };
  if (options.tenant && TENANT_SLUG.test(options.tenant)) headers['x-spur-tenant'] = options.tenant;
  const response = await fetch(webEnv().SPUR_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody(doc, variables)),
    cache: 'no-store',
  });
  return readResponse<R>(response);
}

/** `me`, fetched once per request and shared by the layout and pages. */
export const getMe = cache(async () => (await serverQuery(ShellMeQuery)).me);
