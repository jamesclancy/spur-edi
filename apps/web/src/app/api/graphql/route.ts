import { getIronSession } from 'iron-session';
import { cookies } from 'next/headers';
import { z } from 'zod';
import { TENANT_SLUG } from '../../../lib/graphql';
import { webEnv } from '../../../server/env';
import { isSignedIn, type SessionData, sessionOptions } from '../../../server/session';

const bodySchema = z.strictObject({
  operationName: z.string().max(200).optional(),
  variables: z.record(z.string(), z.unknown()).optional(),
  query: z.string().max(100_000).optional(),
  documentId: z.string().max(200).optional(),
});

const DEFAULT_CODE: Record<number, string> = {
  401: 'UNAUTHENTICATED',
  403: 'FORBIDDEN',
  502: 'INTERNAL',
};

const json = (status: number, message: string) =>
  Response.json(
    { errors: [{ message, extensions: { code: DEFAULT_CODE[status] ?? 'BAD_USER_INPUT' } }] },
    { status },
  );

/** `application/json`, with or without parameters such as `charset`. */
const isJson = (contentType: string | null) =>
  contentType?.split(';', 1)[0]?.trim().toLowerCase() === 'application/json';

/**
 * Same-origin GraphQL endpoint for client components (REQ-WEB-001). It adds the session's bearer
 * token and the tenant header, so the token never reaches the browser. proxy.ts refreshes first.
 * Before the session or the body is read, a request from another origin, or without an Origin,
 * and a body that is not JSON are refused (R-06): defence in depth behind the SameSite=Lax cookie.
 * The answers never echo the request's values.
 */
export async function POST(request: Request): Promise<Response> {
  if (request.headers.get('origin') !== webEnv().appOrigin) {
    return json(403, 'Cross-origin request refused');
  }
  if (!isJson(request.headers.get('content-type'))) {
    return json(415, 'Content-Type must be application/json');
  }
  const session = await getIronSession<SessionData>(await cookies(), sessionOptions());
  if (!isSignedIn(session)) return json(401, 'Not signed in');
  const body = bodySchema.safeParse(await request.json().catch(() => null));
  if (!body.success) return json(400, 'Invalid GraphQL request body');
  const headers: Record<string, string> = {
    authorization: `Bearer ${session.accessToken}`,
    'content-type': 'application/json',
  };
  const tenant = request.headers.get('x-spur-tenant');
  if (tenant !== null) {
    if (!TENANT_SLUG.test(tenant)) return json(400, 'Invalid tenant');
    headers['x-spur-tenant'] = tenant;
  }
  let upstream: Response;
  try {
    upstream = await fetch(webEnv().SPUR_API_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body.data),
      cache: 'no-store',
    });
  } catch {
    // The API is down or unreachable: answer in GraphQL shape rather than Next's generic 500.
    return json(502, 'The Spur API could not be reached');
  }
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
  });
}
