import { z } from 'zod';
import { SetupError } from '../target.ts';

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

export function createApiClient(url: string, apiKey: string, fetchFn: Fetch = fetch): ApiClient {
  return {
    async request(query, variables, schema) {
      const operation = /(?:query|mutation)\s+(\w+)/.exec(query)?.[1] ?? 'request';
      let response: Response;
      try {
        response = await fetchFn(url, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
          body: JSON.stringify({ query, variables }),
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

export { userErrors };
