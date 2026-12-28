import { z } from 'zod';
import { bounded } from '../abort.ts';
import { type GraphqlAnswer, SetupError } from '../target.ts';

export type Fetch = (input: string, init?: RequestInit) => Promise<Response>;

/** A GraphQL client for one tenant's API key (REQ-API-003 `Authorization: Bearer spur_...`). */
export interface ApiClient {
  request<T>(query: string, variables: Record<string, unknown>, schema: z.ZodType<T>): Promise<T>;
}

/**
 * WP-608j: the bound of each request, its body read included (default 30 s; a target option), and
 * the signal that ends it at once (the session's or the target's close).
 */
export interface RequestBounds {
  timeoutMs?: number | undefined;
  signal?: AbortSignal | undefined;
}

/** A request whose failure is neither a timeout nor a close: `the API did not answer ...`. */
class NoAnswer extends Error {}

/** Posts one operation and reads its JSON body, both inside `bounds` (WP-608j deliverable 1). */
async function post(
  operation: string,
  url: string,
  apiKey: string,
  body: unknown,
  fetchFn: Fetch,
  bounds: RequestBounds,
): Promise<unknown> {
  return bounded(operation, bounds, async (signal) => {
    let response: Response;
    try {
      response = await fetchFn(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
        body: JSON.stringify(body),
        signal,
      });
    } catch {
      throw new NoAnswer();
    }
    return response.json().catch(() => {
      if (signal.aborted) throw signal.reason;
      return undefined;
    });
  }).catch((error: unknown) => {
    if (error instanceof NoAnswer) throw new SetupError(`the API did not answer ${operation}`);
    throw error;
  });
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
  bounds: RequestBounds = {},
): ApiClient {
  return {
    async request(query, variables, schema) {
      const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'request';
      const documentId = persisted?.get(query);
      const answer = await post(
        operation,
        url,
        apiKey,
        documentId === undefined ? { query, variables } : { documentId, variables },
        fetchFn,
        bounds,
      );
      const body = (answer ?? {}) as {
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
  bounds: RequestBounds = {},
): Promise<GraphqlAnswer> {
  const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'request';
  const documentId = persisted?.get(query);
  if (persisted !== undefined && documentId === undefined) {
    throw new SetupError(`${operation} is not a persisted document of the runner`);
  }
  const body = (await post(
    operation,
    url,
    apiKey,
    documentId === undefined ? { query, variables } : { documentId, variables },
    fetchFn,
    bounds,
  )) as { data?: unknown; errors?: { extensions?: { code?: unknown } }[] } | null | undefined;
  if (body === null || body === undefined || typeof body !== 'object') {
    throw new SetupError(`the API did not answer ${operation}`);
  }
  return {
    data: body.data ?? undefined,
    errors: (body.errors ?? []).map((e) => String(e.extensions?.code ?? 'ERROR')),
  };
}

export { userErrors };
