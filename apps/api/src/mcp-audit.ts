import type { Logger } from '@spur/adapters-local';
import type { AuditRepository } from '@spur/db';
import {
  apiError,
  type McpCall,
  type Principal,
  parseMcpCallHeaders,
  type SpurContext,
  type ToolCallAuditWriter,
  toolCallRow,
} from '@spur/graphql';
import type { Clock } from '@spur/ports';
import { getOperationAST, parse } from 'graphql';
import type { Plugin } from 'graphql-yoga';

// MCP tool-call audit (WP-815, Q-959, Q-977, REQ-MCP-008): every request that carries
// `Spur-Mcp-Tool` and `Spur-Mcp-Call` writes one row, grouped by call id: the call's entry, then
// continuation rows. Each holds the tool, the operation name and the outcome; never variables,
// results or anything else a caller sends.

interface CallState {
  call: McpCall;
  /** Set once the request is authenticated; a request refused before that is not audited. */
  principal: Principal | null;
  /** From the parsed document when the request got that far, else the name the client sent. */
  operation: string | null;
  /** The document text, to name the operation of a request refused before execution. */
  query: string | null;
  operationName: string | null;
}

/** First `extensions.code` of a result, `ok` without errors. */
export function outcomeOf(result: unknown): string {
  const first = Array.isArray(result) ? result[0] : result;
  if (typeof first !== 'object' || first === null || Symbol.asyncIterator in first) return 'ok';
  const errors = (first as { errors?: readonly { extensions?: { code?: unknown } }[] }).errors;
  if (!errors?.length) return 'ok';
  const code = errors[0]?.extensions?.code;
  return typeof code === 'string' ? code : 'INTERNAL';
}

/** The operation a request names, for one refused before execution; null when it cannot tell. */
export function operationNameOf(query: string | null, operationName: string | null): string | null {
  if (query === null) return operationName;
  try {
    return getOperationAST(parse(query), operationName)?.name?.value ?? null;
  } catch {
    return null;
  }
}

export interface McpCallAudit {
  /** Right after authentication, so a later refusal (FORBIDDEN, RATE_LIMITED) is still audited. */
  authenticated(request: Request, principal: Principal): void;
  /**
   * Validates the headers as the request is parsed (a 400 before the operation runs when they are
   * malformed), captures operation names, and writes the entry once the result is known.
   */
  plugin: Plugin<SpurContext>;
}

export function createMcpCallAudit(deps: {
  writer: ToolCallAuditWriter;
  clock: Clock;
  logger: Logger;
}): McpCallAudit {
  const calls = new WeakMap<Request, CallState>();
  return {
    authenticated(request, principal) {
      const state = calls.get(request);
      if (state !== undefined) state.principal = principal;
    },
    plugin: {
      onRequestParse({ request }) {
        const call = parseMcpCallHeaders(request.headers);
        if (call === null) return;
        calls.set(request, {
          call,
          principal: null,
          operation: null,
          query: null,
          operationName: null,
        });
      },
      onParams({ request, params }) {
        const state = calls.get(request);
        if (state === undefined) return;
        state.query = typeof params.query === 'string' ? params.query : null;
        state.operationName = params.operationName ?? null;
      },
      onExecute({ args }) {
        const request = (args.contextValue as { request?: Request }).request;
        const state = request === undefined ? undefined : calls.get(request);
        if (state === undefined) return;
        const name = getOperationAST(args.document, args.operationName)?.name?.value;
        state.operation = name ?? 'anonymous';
      },
      async onResultProcess({ request, result, setResult }) {
        const state = calls.get(request);
        calls.delete(request);
        const tenantId = state?.principal?.tenantId;
        // Without a tenant there is nowhere to write; only `me` resolves then (Q-070).
        if (state === undefined || state.principal === null || tenantId == null) return;
        try {
          await deps.writer.writeToolCall({
            tenantId,
            actorId: state.principal.userId,
            call: state.call,
            operation: state.operation ?? operationNameOf(state.query, state.operationName),
            outcome: outcomeOf(result),
            at: deps.clock.now(),
          });
        } catch (error) {
          // An unaudited tool call must not return data (REQ-MCP-008): answer INTERNAL instead.
          deps.logger.error('mcp tool call audit failed', {
            tenantId,
            errorName: error instanceof Error ? error.name : 'unknown',
          });
          setResult({ errors: [apiError('INTERNAL', 'Unexpected error')] });
        }
      },
    },
  };
}

/** The unique-violation SQLSTATE, found on the error or the driver error it wraps. */
const isUniqueViolation = (error: unknown): boolean => {
  for (let e: unknown = error, depth = 0; e != null && depth < 5; depth++) {
    if ((e as { code?: unknown }).code === '23505') return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
};

/**
 * Tool-call rows in Postgres (Q-977). The first request of a call inserts the entry under its
 * derived id; when that id exists, the request inserts a continuation row instead. Rows are never
 * updated: `audit_event` is append-only for `spur_app` (WP-005).
 */
export function dbToolCallWriter(repo: AuditRepository, clock: Clock): ToolCallAuditWriter {
  return {
    async writeToolCall(update) {
      try {
        await repo.insert(toolCallRow(update, false, clock));
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        await repo.insert(toolCallRow(update, true, clock));
      }
    },
  };
}
