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
  /** The API's `extensions.reason`, when it gave one (e.g. `MCP_PAYLOAD_ACCESS_OFF`, CR-094). */
  readonly reason: string | undefined;
  constructor(code: string, message: string, reason?: string) {
    super(message);
    this.code = code;
    this.reason = reason;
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
  /** `call` null: a request that is not part of a tool call, sent without the tool-call headers. */
  request<R, V, T>(
    call: ToolCall | null,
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

/** True for a document whose operation is a mutation. */
const isMutation = (text: string) => /\bmutation\s+\w+/.test(text) && !/\bquery\s+\w+/.test(text);

/**
 * WP-818: a mutation whose answer was lost after it was sent may have run. Saying "could not be
 * reached" would invite a retry, and for a resend the files would go to partners twice.
 */
export const OUTCOME_UNKNOWN_MESSAGE =
  'The request may have run. Check the run with list_runs or get_run before calling again.';

/** Connection errors raised before any byte of the request reached the API. */
const NOT_SENT = new Set(['ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH']);
const neverSent = (error: unknown): boolean => {
  const cause = (error as { cause?: { code?: unknown } } | null)?.cause;
  return typeof cause?.code === 'string' && NOT_SENT.has(cause.code);
};

/** Codes that state the API refused a request without running it. */
const REFUSED = new Set([
  'UNAUTHENTICATED',
  'FORBIDDEN',
  'BAD_USER_INPUT',
  'RATE_LIMITED',
  'PERSISTED_QUERY_NOT_FOUND',
  'GRAPHQL_VALIDATION_FAILED',
  'NOT_FOUND',
  'CONFIG_INVALID',
]);

/** The persisted-document request body: operation name, variables and hash, never the text. */
export function persistedBody(document: TypedDocumentString<unknown, unknown>, variables: unknown) {
  const hash: unknown = document.__meta__?.hash;
  const name = operationName(document.toString());
  if (typeof hash !== 'string' || name === undefined) {
    throw new Error('An MCP operation has no persisted hash; run codegen');
  }
  return { operationName: name, variables, documentId: hash };
}

/** Longest wait for one API request; a hung API then gives UNAVAILABLE, not a stuck session. */
export const API_TIMEOUT_MS = 30_000;

/** Header naming the tenant a user token acts in (Q-070, apps/api `TENANT_HEADER`). */
export const TENANT_HEADER = 'x-spur-tenant';

export function createSpurApiClient(options: {
  endpoint: URL;
  /**
   * The bearer: the stdio server's API key, or (WP-819) a function giving the hosted session's
   * latest access token, read at each request.
   */
  apiKey: string | (() => string);
  /** WP-819: the tenant id a hosted session is bound to, sent on every request (REQ-MCP-003). */
  tenant?: string;
  fetch?: Fetch;
  /** Default API_TIMEOUT_MS. */
  timeoutMs?: number;
}): SpurApiClient {
  const fetch: Fetch = options.fetch ?? ((input, init) => globalThis.fetch(input, init));
  const { apiKey, tenant } = options;
  const bearer = typeof apiKey === 'string' ? () => apiKey : apiKey;
  return {
    get secret() {
      return bearer();
    },
    async request(call, document, variables, schema) {
      const body = persistedBody(document as TypedDocumentString<unknown, unknown>, variables);
      // Once a mutation is sent, any failure but a stated refusal leaves its outcome unknown.
      const mutation = isMutation(document.toString());
      const lost = (code: string, message: string) =>
        mutation
          ? new ToolFailure('OUTCOME_UNKNOWN', OUTCOME_UNKNOWN_MESSAGE)
          : new ToolFailure(code, message);
      let response: Response;
      try {
        response = await fetch(options.endpoint, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${bearer()}`,
            ...(tenant === undefined ? {} : { [TENANT_HEADER]: tenant }),
            'content-type': 'application/json',
            accept: 'application/graphql-response+json, application/json',
            ...(call === null
              ? {}
              : { [MCP_TOOL_HEADER]: call.tool, [MCP_CALL_HEADER]: call.callId }),
          },
          body: JSON.stringify(body),
          redirect: 'error',
          signal: AbortSignal.timeout(options.timeoutMs ?? API_TIMEOUT_MS),
        });
      } catch (error) {
        if (neverSent(error)) {
          throw new ToolFailure('UNAVAILABLE', 'The Spur API could not be reached');
        }
        throw lost('UNAVAILABLE', 'The Spur API could not be reached');
      }
      const json: unknown = await response.json().catch(() => undefined);
      const envelope = envelopeSchema.safeParse(json);
      if (!envelope.success) {
        throw lost(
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
        const reason = error.extensions?.reason;
        throw REFUSED.has(code)
          ? new ToolFailure(code, message, typeof reason === 'string' ? codeOf(reason) : undefined)
          : lost(code, message);
      }
      const data = schema.safeParse(envelope.data.data);
      if (!data.success) {
        throw lost('INTERNAL', 'The Spur API result is not as expected');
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
