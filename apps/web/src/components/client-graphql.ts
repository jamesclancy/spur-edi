'use client';
import { type Document, readResponse, requestBody } from '../lib/graphql';

/**
 * Sends a typed document from the browser through the same-origin /api/graphql handler, which
 * adds the bearer token server-side (REQ-WEB-001). The cookie travels; the token does not.
 */
export async function clientQuery<R, V>(
  doc: Document<R, V>,
  tenant: string,
  variables?: V,
): Promise<R> {
  const response = await fetch('/api/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-spur-tenant': tenant },
    body: JSON.stringify(requestBody(doc, variables)),
  });
  return readResponse<R>(response);
}
