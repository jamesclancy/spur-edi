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

const json = (status: number, message: string) =>
  Response.json(
    {
      errors: [
        { message, extensions: { code: status === 401 ? 'UNAUTHENTICATED' : 'BAD_USER_INPUT' } },
      ],
    },
    { status },
  );

/**
 * Same-origin GraphQL endpoint for client components (REQ-WEB-001). It adds the session's bearer
 * token and the tenant header, so the token never reaches the browser. proxy.ts refreshes first.
 */
export async function POST(request: Request): Promise<Response> {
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
  const upstream = await fetch(webEnv().SPUR_API_URL, {
    method: 'POST',
    headers,
    body: JSON.stringify(body.data),
    cache: 'no-store',
  });
  return new Response(upstream.body, {
    status: upstream.status,
    headers: { 'content-type': upstream.headers.get('content-type') ?? 'application/json' },
  });
}
