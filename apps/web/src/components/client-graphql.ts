'use client';
import { type Document, readResponse, requestBody } from '../lib/graphql';

/**
 * Sends a typed document from the browser through the same-origin /api/graphql handler, which
 * adds the bearer token server-side (REQ-WEB-001). The cookie travels; the token does not.
 */
export async function clientQuery<R, V>(
  doc: Document<R, V>,
  /** Null before a tenant is chosen, as on the invitation page (Q-070). */
  tenant: string | null,
  variables?: V,
): Promise<R> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (tenant !== null) headers['x-spur-tenant'] = tenant;
  const response = await fetch('/api/graphql', {
    method: 'POST',
    headers,
    body: JSON.stringify(requestBody(doc, variables)),
  });
  return readResponse<R>(response);
}
