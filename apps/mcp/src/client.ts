import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { TypedDocumentString } from './gql/graphql.ts';

// The GraphQL client of the MCP tools (WP-816), after the CLI's (apps/cli/src/config/client.ts):
// plain fetch, every operation sent as a persisted document (hash only, REQ-API-006), the API key
// as a bearer token, every response validated with Zod. Each request also carries the tool-call
// audit headers (Q-959, WP-815), so the API writes the call's audit entry.

/** Header names as the API reads them (packages/graphql/src/audit.ts, WP-815). */
export const MCP_TOOL_HEADER = 'Spur-Mcp-Tool';
export const MCP_CALL_HEADER = 'Spur-Mcp-Call';

/** A refusal or failure from the API, which a tool returns as a tool error with `code`. */
export class ToolFailure extends Error {
  override name = 'ToolFailure';
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** One tool call: its name and a fresh UUID, sent on every request it makes. */
export interface ToolCall {
  tool: string;
  callId: string;
}

export const newToolCall = (tool: string): ToolCall => ({ tool, callId: randomUUID() });

export type Fetch = (input: URL, init: RequestInit) => Promise<Response>;

export interface SpurApiClient {
  /** The key, so tool results can be redacted of it (REQ-SEC-005). */
  readonly secret: string;
  request<R, V, T>(
    call: ToolCall,
    document: TypedDocumentString<R, V>,
    variables: V,
    schema: z.ZodType<T>,
  ): Promise<T>;
}

const envelopeSchema = z.object({
  data: z.unknown().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        extensions: z
          .object({
            code: z.string().optional(),
            retryAfterSeconds: z.number().int().positive().max(3600).optional(),
          })
          .loose()
          .optional(),
      }),
    )
    .optional(),
});

/** API codes are upper-case words; anything else is reported as INTERNAL. */
const CODE = /^[A-Z][A-Z0-9_]{0,63}$/;
const codeOf = (code: string | undefined) =>
  code !== undefined && CODE.test(code) ? code : 'INTERNAL';

/** The operation name of a document, for the request body. */
const operationName = (text: string) => /\b(?:query|mutation)\s+(\w+)/.exec(text)?.[1];

/** The persisted-document request body: operation name, variables and hash, never the text. */
export function persistedBody(document: TypedDocumentString<unknown, unknown>, variables: unknown) {
  const hash: unknown = document.__meta__?.hash;
  const name = operationName(document.toString());
  if (typeof hash !== 'string' || name === undefined) {
    throw new Error('An MCP operation has no persisted hash; run codegen');
  }
  return { operationName: name, variables, documentId: hash };
}

export function createSpurApiClient(options: {
  endpoint: URL;
  apiKey: string;
  fetch?: Fetch;
}): SpurApiClient {
  const fetch: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  return {
    secret: options.apiKey,
    async request(call, document, variables, schema) {
      const body = persistedBody(document as TypedDocumentString<unknown, unknown>, variables);
      let response: Response;
      try {
        response = await fetch(options.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${options.apiKey}`,
            'content-type': 'application/json',
            accept: 'application/graphql-response+json, application/json',
            [MCP_TOOL_HEADER]: call.tool,
            [MCP_CALL_HEADER]: call.callId,
          },
          body: JSON.stringify(body),
          redirect: 'error',
        });
      } catch {
        throw new ToolFailure('UNAVAILABLE', 'The Spur API could not be reached');
      }
      const json: unknown = await response.json().catch(() => undefined);
      const envelope = envelopeSchema.safeParse(json);
      if (!envelope.success) {
        throw new ToolFailure(
          'INTERNAL',
          `The Spur API answered with status ${response.status} and no GraphQL result`,
        );
      }
      const [error] = envelope.data.errors ?? [];
      if (error !== undefined) {
        const code = codeOf(error.extensions?.code);
        const retry = error.extensions?.retryAfterSeconds ?? retryAfter(response);
        const message =
          code === 'RATE_LIMITED' && retry !== undefined
            ? `${error.message}; retry after ${retry} seconds`
            : error.message;
        throw new ToolFailure(code, message);
      }
      const data = schema.safeParse(envelope.data.data);
      if (!data.success) {
        throw new ToolFailure('INTERNAL', 'The Spur API result is not as expected');
      }
      return data.data;
    },
  };
}

/** Whole seconds from a `Retry-After` header, when it holds a number. */
function retryAfter(response: Response): number | undefined {
  const value = Number(response.headers.get('retry-after'));
  return Number.isInteger(value) && value > 0 ? value : undefined;
}
