import { z } from 'zod';
import type { TypedDocumentString } from '../gql/graphql.ts';

// The GraphQL client of `spur config` (WP-607): plain fetch, every operation sent as a persisted
// document (hash only, REQ-API-006), the API key as a bearer token (REQ-API-003), and every
// response validated with Zod before it is used.

/** A refusal or failure reported by the API or a transfer; the CLI exits 1 with its code. */
export class RemoteError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'RemoteError';
    this.code = code;
  }
}

/** A URL the CLI refuses to use; a usage error (exit 2). */
export class UrlError extends Error {}

const LOOPBACK = /^(?:localhost|127(?:\.\d{1,3}){3}|\[::1\])$/i;

/**
 * Parses a URL the CLI sends the key or a bundle to: https, or http only on a loopback host, so
 * neither the API key nor a bundle crosses a network in clear text (REQ-SEC-003). `what` names
 * the URL in the message; the URL itself is never echoed, since a signed one carries a signature.
 */
export function secureUrl(raw: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new UrlError(`${what} is not a URL`);
  }
  const ok = url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.test(url.hostname));
  if (!ok) throw new UrlError(`${what} must use https (http only for localhost)`);
  if (url.username !== '' || url.password !== '') {
    throw new UrlError(`${what} must not carry credentials`);
  }
  return url;
}

/** The GraphQL endpoint of `--api`: the URL as given when it ends in /graphql, else `<url>/graphql`. */
export function graphqlEndpoint(api: string): URL {
  const url = secureUrl(api, '--api');
  if (!url.pathname.endsWith('/graphql')) {
    url.pathname = `${url.pathname.replace(/\/$/, '')}/graphql`;
  }
  url.search = '';
  url.hash = '';
  return url;
}

const envelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        extensions: z.object({ code: z.string().optional() }).loose().optional(),
      }),
    )
    .optional(),
});

/** API codes are upper-case words; anything else is reported as INTERNAL. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const codeOf = (code: string | undefined) =>
  code !== undefined && CODE.test(code) ? code : 'INTERNAL';

export const userErrorSchema = z.object({
  field: z.array(z.string()).nullable().optional(),
  code: z.string(),
  message: z.string(),
});
export type UserError = z.infer<typeof userErrorSchema>;

/** The first UserError of a payload as a RemoteError. */
export function userErrorsFault(errors: readonly UserError[]): RemoteError | undefined {
  const [first] = errors;
  if (first === undefined) return undefined;
  const field = first.field?.length ? ` (${first.field.join('.')})` : '';
  return new RemoteError(codeOf(first.code), `${first.message}${field}`);
}

export type Fetch = (input: URL, init: RequestInit) => Promise<Response>;

export interface GraphQLClient {
  request<R, V, T>(
    document: TypedDocumentString<R, V>,
    variables: V,
    schema: z.ZodType<T>,
  ): Promise<T>;
}

/** The operation name of a document, for the request body. */
const operationName = (text: string) => /\b(?:query|mutation)\s+(\w+)/.exec(text)?.[1];

/** The persisted-document request body: operation name, variables and hash, never the text. */
export function persistedBody(document: TypedDocumentString<unknown, unknown>, variables: unknown) {
  const hash: unknown = document.__meta__?.hash;
  const name = operationName(document.toString());
  if (typeof hash !== 'string' || name === undefined) {
    throw new Error('A CLI operation has no persisted hash; run codegen');
  }
  return { operationName: name, variables, documentId: hash };
}

export function createGraphQLClient(endpoint: URL, apiKey: string, fetch: Fetch): GraphQLClient {
  return {
    async request(document, variables, schema) {
      const body = persistedBody(document as TypedDocumentString<unknown, unknown>, variables);
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${apiKey}`,
            'content-type': 'application/json',
            accept: 'application/graphql-response+json, application/json',
          },
          body: JSON.stringify(body),
          redirect: 'error',
        });
      } catch {
        throw new RemoteError(
          'UNAVAILABLE',
          `The API could not be reached (${body.operationName})`,
        );
      }
      const json: unknown = await response.json().catch(() => undefined);
      const envelope = envelopeSchema.safeParse(json);
      if (!envelope.success) {
        throw new RemoteError(
          'INTERNAL',
          `The API answered ${body.operationName} with status ${response.status} and no GraphQL result`,
        );
      }
      const [error] = envelope.data.errors ?? [];
      if (error !== undefined) throw new RemoteError(codeOf(error.extensions?.code), error.message);
      const data = schema.safeParse(envelope.data.data);
      if (!data.success) {
        throw new RemoteError(
          'INTERNAL',
          `The API's ${body.operationName} result is not as expected`,
        );
      }
      return data.data;
    },
  };
}
