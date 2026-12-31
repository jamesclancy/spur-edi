// The synchronous endpoints of REQ-API-015 (WP-821, Q-963): `POST /sync/{tenant}/validate` and
// `POST /sync/{tenant}/translate`, beside `POST /inbound/...` and outside GraphQL, so payload bytes
// never travel through GraphQL (section 13). Both run on the dry-run path over memory stores made
// for the call and dropped after it: no artifact, run, counter move, state write or stored payload.
import { createMemoryTrackingStore, type Logger, MemoryBlobStore } from '@spur/adapters-local';
import type { ChannelRegistry } from '@spur/channels';
import { isSpurError } from '@spur/domain';
import {
  budgetSpent,
  createMetrics,
  type MetricsSink,
  SYNC_MAX_OUTPUTS,
  syncTranslate,
  syncValidate,
} from '@spur/engine';
import {
  MCP_PAYLOAD_ACCESS_OFF,
  type Principal,
  parseMcpCallHeaders,
  ROLE_RANK,
} from '@spur/graphql';
import type { Clock, ConfigSnapshots, ScriptRuntime } from '@spur/ports';
import { z } from 'zod';
import { type Authenticator, type Session, TENANT_HEADER } from './auth.ts';
import { placeholderSecrets } from './placeholder-secrets.ts';
import { enforceRateLimit, type RateLimiter } from './rate-limit.ts';

/** Q-963: the largest body either endpoint reads, 1 MiB; a larger one answers 413. */
export const SYNC_MAX_BODY_BYTES = 1024 * 1024;
/** Q-963: the whole call's time limit, 10 seconds. */
export const SYNC_BUDGET_MS = 10_000;

export interface SyncDeps {
  authenticator: Authenticator;
  rateLimiter: RateLimiter;
  /** Read only: the tenant's current snapshot. */
  snapshots: Pick<ConfigSnapshots, 'current'>;
  /** The mapping sandbox, with its REQ-SCR-003 limits; it keeps no state between runs (Q-291). */
  scripts: ScriptRuntime;
  channels: ChannelRegistry;
  clock: Clock;
  /**
   * Tenant, principal kind, endpoint, outcome, status and duration only: never the body or an
   * output.
   */
  logger: Logger;
  metrics: MetricsSink;
  /** OAuth clients whose tokens are MCP requests (CR-094). */
  mcpClientIds?: ReadonlySet<string>;
  /** Default `SYNC_BUDGET_MS`; tests lower it. */
  budgetMs?: number;
  /** Default the engine's `SYNC_MAX_OUTPUT_BYTES`; tests lower it. */
  maxOutputBytes?: number;
}

type Endpoint = 'validate' | 'translate';
/** The `outcome` dimension: few values, never a tenant or a caller. */
type Outcome = 'ok' | 'issues' | 'refused' | 'rate_limited' | 'error';

/** What the log line may say about the caller: the tenant and the kind, never who (P8-F01). */
interface Seen {
  tenantId?: string;
  principalKind?: Principal['kind'];
}

const PATH = /^\/sync\/([^/]+)\/([^/]+)\/?$/;

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      ...headers,
    },
  });

const refusal = (status: number, code: string, message: string, extra: object = {}) =>
  json(status, { code, message, ...extra });

/** A path segment decoded, or null when it is absent or not valid percent-encoding. */
const safeDecode = (segment: string | undefined): string | null => {
  if (segment === undefined) return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
};

const notFound = () => refusal(404, 'NOT_FOUND', 'Not found');
const tooLarge = () =>
  refusal(413, 'FILE_TOO_LARGE', `The body is larger than ${SYNC_MAX_BODY_BYTES} bytes`);

/** Codes, bounded: `?grammar=`, `?route=` and `?channel=` name config items by code. */
const code = z.string().min(1).max(100);
const validateQuery = z.object({
  grammar: code,
  version: z
    .string()
    .regex(/^[1-9][0-9]{0,8}$/)
    .transform(Number)
    .optional(),
});
const translateQuery = z.object({ route: code, channel: code.optional() });

/**
 * The body, or null as soon as it passes `SYNC_MAX_BODY_BYTES`: a declared length over it is
 * refused before anything is read, and a stream is cancelled at the first byte over it.
 */
async function readBody(request: Request): Promise<Uint8Array | null> {
  if (request.body === null) return new Uint8Array();
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > SYNC_MAX_BODY_BYTES) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks, total);
}

const declaredTooLarge = (request: Request): boolean => {
  const declared = request.headers.get('content-length');
  return declared !== null && Number(declared) > SYNC_MAX_BODY_BYTES;
};

/** The graphql error code of an authentication failure, if it is one. */
const authCodeOf = (error: unknown): { code: string; reason?: unknown } | null => {
  const extensions = (error as { extensions?: { code?: unknown; reason?: unknown } }).extensions;
  return typeof extensions?.code === 'string'
    ? { code: extensions.code, reason: extensions.reason }
    : null;
};

/** True when the session belongs to the path's tenant, named by slug or id (REQ-SEC-001). */
async function ownsTenant(session: Session, pathTenant: string): Promise<boolean> {
  const { tenantId } = session.principal;
  if (tenantId === null) return false;
  const [tenant] = await session.identity.getTenants([tenantId]);
  return tenant !== null && tenant !== undefined
    ? tenant.slug === pathTenant || tenant.id === pathTenant.toLowerCase()
    : false;
}

/** Section 15: validate for every role, translate from Operator; never a scoped member. */
function roleRefusal(principal: Principal, endpoint: Endpoint): Response | null {
  // SPEC-Q-1071: scoped members read no grammars, mappings or routes (REQ-SEC-015).
  if (principal.partnerScope !== undefined) {
    return refusal(403, 'FORBIDDEN', 'A membership limited to partners cannot use this endpoint');
  }
  const min = endpoint === 'translate' ? ROLE_RANK.operator : ROLE_RANK.viewer;
  if (principal.role === null || ROLE_RANK[principal.role] < min) {
    return refusal(403, 'FORBIDDEN', 'Your role does not allow this action');
  }
  return null;
}

/**
 * The handler for `POST /sync/{tenant}/{validate|translate}`. Order: size by the declared length,
 * authentication (a token picks the path's tenant; another tenant answers 404), role, the MCP
 * payload setting for translate, the rate limit, then the body, read up to the limit, and the
 * engine within the time limit. Each call is one log line and two metrics, without content.
 */
export function createSyncHandler(deps: SyncDeps): (request: Request) => Promise<Response> {
  const budgetMs = deps.budgetMs ?? SYNC_BUDGET_MS;
  const metrics = createMetrics(deps.metrics, deps.clock);
  const mcpClientIds = deps.mcpClientIds ?? new Set<string>();

  async function handle(
    request: Request,
    endpoint: Endpoint,
    pathTenant: string,
    seen: Seen,
  ): Promise<{ response: Response; outcome: Outcome }> {
    const refused = (response: Response) => ({ response, outcome: 'refused' as const });
    if (request.method !== 'POST') {
      return refused(refusal(405, 'METHOD_NOT_ALLOWED', 'Use POST', {}));
    }
    if (declaredTooLarge(request)) return refused(tooLarge());

    // A token's tenant is the path's, picked among the caller's memberships (Q-070).
    const headers = new Headers(request.headers);
    headers.set(TENANT_HEADER, pathTenant);
    let session: Session;
    try {
      session = await deps.authenticator.authenticate(headers);
    } catch (error) {
      const auth = authCodeOf(error);
      if (auth?.code === 'UNAUTHENTICATED') {
        return refused(refusal(401, 'UNAUTHENTICATED', 'Authentication required'));
      }
      if (auth?.code === 'FORBIDDEN') {
        // Not a member of the path's tenant: as if it did not exist. MFA refusals stay 403.
        if (auth.reason !== 'MFA_REQUIRED') return refused(notFound());
        return refused(refusal(403, 'FORBIDDEN', 'MFA is required', { reason: auth.reason }));
      }
      throw error;
    }
    const { principal } = session;
    seen.principalKind = principal.kind;
    if (!(await ownsTenant(session, pathTenant))) return refused(notFound());
    const tenantId = principal.tenantId as string;
    seen.tenantId = tenantId;
    const denied = roleRefusal(principal, endpoint);
    if (denied !== null) return refused(denied);
    if (endpoint === 'translate' && (await isMcp(request, session))) {
      // CR-094, WP-839: outputs are payload content; MCP callers need the tenant setting.
      if (!(await session.identity.mcpPayloadAccess(tenantId))) {
        return refused(
          refusal(403, 'FORBIDDEN', 'The tenant has not turned on MCP payload access', {
            reason: MCP_PAYLOAD_ACCESS_OFF,
          }),
        );
      }
    }
    const limited = await enforceRateLimit(deps.rateLimiter, principal, 'sync');
    if (limited !== null) return { response: limited, outcome: 'rate_limited' };

    const params = Object.fromEntries(new URL(request.url).searchParams);
    const query = (endpoint === 'validate' ? validateQuery : translateQuery).safeParse(params);
    if (!query.success) {
      const field = String(query.error.issues[0]?.path[0] ?? '');
      const named = field === 'version' ? 'grammar' : field;
      return refused(
        refusal(400, 'FIELD_INVALID', `The query parameter ${field} is missing or invalid`, {
          field: named,
        }),
      );
    }
    const bytes = await readBody(request);
    if (bytes === null) return refused(tooLarge());

    try {
      const answer =
        endpoint === 'validate'
          ? await validate(tenantId, query.data as z.infer<typeof validateQuery>, bytes)
          : await translate(tenantId, query.data as z.infer<typeof translateQuery>, bytes);
      return answer;
    } catch (error) {
      if (!isSpurError(error)) throw error;
      const field = error.details?.field;
      if (error.code === 'NOT_FOUND' || error.code === 'FIELD_INVALID') {
        // A tenant without a snapshot has no grammar or route either.
        const named =
          typeof field === 'string' ? field : endpoint === 'validate' ? 'grammar' : 'route';
        return refused(refusal(400, error.code, error.message, { field: named }));
      }
      throw error;
    }
  }

  async function isMcp(request: Request, session: Session): Promise<boolean> {
    let headers: unknown = null;
    try {
      headers = parseMcpCallHeaders(request.headers);
    } catch {
      // Half-present MCP headers still say the caller is an MCP client.
      return true;
    }
    return (
      headers !== null || (session.clientId !== undefined && mcpClientIds.has(session.clientId))
    );
  }

  async function validate(
    tenantId: string,
    query: z.infer<typeof validateQuery>,
    bytes: Uint8Array,
  ): Promise<{ response: Response; outcome: Outcome }> {
    const result = await syncValidate(deps.snapshots, {
      tenantId,
      messageType: query.grammar,
      ...(query.version === undefined ? {} : { version: query.version }),
      bytes,
    });
    return {
      response: json(200, {
        ok: result.ok,
        documents: result.documents,
        issues: result.issues,
      }),
      outcome: result.ok ? 'ok' : 'issues',
    };
  }

  async function translate(
    tenantId: string,
    query: z.infer<typeof translateQuery>,
    bytes: Uint8Array,
  ): Promise<{ response: Response; outcome: Outcome }> {
    const { clock } = deps;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<'late'>((resolve) => {
      timer = setTimeout(() => {
        controller.abort();
        resolve('late');
      }, budgetMs);
    });
    const work = syncTranslate(
      {
        snapshots: deps.snapshots,
        scratch: {
          clock,
          // REQ-CH-004 (WP-838b, P8-F01): outputs go back to the caller, so no stored secret.
          secrets: placeholderSecrets,
          scripts: deps.scripts,
          blobs: new MemoryBlobStore({ clock }),
          tracking: createMemoryTrackingStore({ clock }),
        },
        channels: deps.channels,
      },
      {
        tenantId,
        routeCode: query.route,
        ...(query.channel === undefined ? {} : { channelCode: query.channel }),
        bytes,
        maxOutputs: SYNC_MAX_OUTPUTS,
        ...(deps.maxOutputBytes === undefined ? {} : { maxOutputBytes: deps.maxOutputBytes }),
        signal: controller.signal,
      },
    );
    // A run past the limit is answered now; it stops at its next job, and a mapping in progress
    // at its own CPU limit (REQ-SCR-003).
    work.catch(() => undefined);
    let result: Awaited<typeof work> | 'late';
    try {
      result = await Promise.race([work, late]);
    } finally {
      clearTimeout(timer);
    }
    if (result === 'late') {
      const spent = budgetSpent();
      return {
        response: json(200, {
          ok: false,
          documents: 0,
          issues: [
            {
              code: spent.code,
              severity: 'error',
              message: spent.message,
              recordId: null,
              path: null,
              field: null,
              segment: null,
              byteOffset: null,
            },
          ],
          outputs: [],
          placeholders: true,
        }),
        outcome: 'issues',
      };
    }
    if (result.outputCount > SYNC_MAX_OUTPUTS) {
      return {
        response: refusal(
          422,
          'TOO_MANY_OUTPUTS',
          `The body gives ${result.outputCount} outputs; at most ${SYNC_MAX_OUTPUTS} are returned`,
        ),
        outcome: 'refused',
      };
    }
    if (result.outputs.length < result.outputCount) {
      return {
        response: refusal(422, 'OUTPUTS_TOO_LARGE', 'The outputs are too large to return'),
        outcome: 'refused',
      };
    }
    return {
      response: json(200, {
        ok: result.ok,
        documents: result.documents,
        issues: result.issues,
        outputs: result.outputs,
        // Q-291, Q-963: counters and state start empty; not for sending to a partner.
        placeholders: true,
      }),
      outcome: result.ok ? 'ok' : 'issues',
    };
  }

  return async (request) => {
    const match = PATH.exec(new URL(request.url).pathname);
    const endpoint = match?.[2];
    const pathTenant = safeDecode(match?.[1]);
    if (pathTenant === null || (endpoint !== 'validate' && endpoint !== 'translate')) {
      return notFound();
    }
    const started = deps.clock.now().getTime();
    const seen: Seen = {};
    let answer: { response: Response; outcome: Outcome };
    try {
      answer = await handle(request, endpoint, pathTenant, seen);
    } catch (error) {
      // The code only, never a message, which could quote the body.
      deps.logger.error('sync call failed', {
        endpoint,
        errorCode: isSpurError(error) ? error.code : 'INTERNAL',
      });
      answer = {
        response: refusal(500, 'INTERNAL', 'Internal error'),
        outcome: 'error',
      };
    }
    const durationMs = deps.clock.now().getTime() - started;
    const dimensions = { endpoint, outcome: answer.outcome };
    metrics.emit('SyncCalls', 1, dimensions);
    metrics.emit('SyncDurationMs', durationMs, dimensions);
    deps.logger.info('sync call', {
      tenantId: seen.tenantId ?? null,
      principalKind: seen.principalKind ?? null,
      endpoint,
      outcome: answer.outcome,
      status: answer.response.status,
      durationMs,
    });
    return answer.response;
  };
}
