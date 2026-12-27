import { z } from 'zod';
import { type GraphqlAnswer, SetupError } from '../target.ts';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A GraphQL client for one tenant's API key (REQ-API-003 `Authorization: Bearer spur_...`). */
export interface ApiClient {
  request<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T>;
}

const userErrors = z.array(z.object({ code: z.string(), field: z.array(z.string()).nullish() }));

/** Throws a SetupError naming the operation and the error codes (never the messages' values). */
export function refuseErrors(operation: string, errors: z.infer<typeof userErrors>): void {
  if (errors.length > 0) {
    const codes = errors.map((e) => `${e.code}${e.field ? ` at ${e.field.join('.')}` : ''}`);
    throw new SetupError(`${operation} refused (${codes.join(', ')})`);
  }
}

/**
 * `persisted` maps document text to its persisted id (REQ-API-006): a document in it is sent as
 * `documentId` only, as the production API requires (WP-608d); any other as text.
 */
export function createApiClient(
  url: string,
  apiKey: string,
  fetchFn: Fetch = fetch,
  persisted?: ReadonlyMap<string, string>,
): ApiClient {
  return {
    async request(query, variables, schema) {
      const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'request';
      const documentId = persisted?.get(query);
      let response: Response;
      try {
        response = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify(
            documentId === undefined ? { query, variables } : { documentId, variables },
          ),
        });
      } catch {
        throw new SetupError(`the API did not answer ${operation}`);
      }
      const body = (await response.json().catch(() => ({}))) as {
        data?: unknown;
        errors?: { extensions?: { code?: unknown } }[];
      };
      if (body.errors !== undefined && body.errors.length > 0) {
        const codes = body.errors.map((e) => String(e.extensions?.code ?? 'ERROR'));
        throw new SetupError(`${operation} failed (${[...new Set(codes)].join(', ')})`);
      }
      const parsed = schema.safeParse(body.data);
      if (!parsed.success) throw new SetupError(`${operation} returned an unexpected shape`);
      return parsed.data;
    },
  };
}

/**
 * Sends one operation and returns its answer as is: `data` and the codes of top-level errors
 * (REQ-API-004), for operator actions whose refusal is the expected outcome (CR-037 section 9).
 * Only a failed request or a body that is not GraphQL throws. With `persisted` (the `aws`
 * target), the document is sent as its `documentId` only, and one the map lacks is refused before
 * any request: the text path of Q-867 point 2 is gone (CR-065 recorded decision, WP-608g).
 */
export async function graphqlAnswer(
  url: string,
  apiKey: string,
  query: string,
  variables: Record<string, unknown>,
  fetchFn: Fetch = fetch,
  persisted?: ReadonlyMap<string, string>,
): Promise<GraphqlAnswer> {
  const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'request';
  const documentId = persisted?.get(query);
  if (persisted !== undefined && documentId === undefined) {
    throw new SetupError(`${operation} is not a persisted document of the runner`);
  }
  let body: { data?: unknown; errors?: { extensions?: { code?: unknown } }[] };
  try {
    const response = await fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(
        documentId === undefined ? { query, variables } : { documentId, variables },
      ),
    });
    body = (await response.json()) as typeof body;
  } catch {
    throw new SetupError(`the API did not answer ${operation}`);
  }
  if (body === null || typeof body !== 'object') {
    throw new SetupError(`the API did not answer ${operation}`);
  }
  return {
    data: body.data ?? undefined,
    errors: (body.errors ?? []).map((e) => String(e.extensions?.code ?? 'ERROR')),
  };
}

export { userErrors };
