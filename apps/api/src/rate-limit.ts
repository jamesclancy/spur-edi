import type { Logger } from '@spur/adapters-local';
import { isSpurError, type RateLimitSettings } from '@spur/domain';
import { type Principal, RATE_LIMITED_MESSAGE } from '@spur/graphql';
import type { Clock, TrackingStore } from '@spur/ports';

// REQ-API-014, Q-960 (WP-801): fixed one-minute windows per API key, and per user and tenant,
// counted with one atomic conditional increment per request (CR-095), failing open.

/** Scripts cannot write `sys.` namespaces (CR-042 open point 7), so no mapping can touch these. */
export const RATE_LIMIT_NAMESPACE = 'sys.ratelimit';
/** A window entry outlives its minute by one more, then DynamoDB TTL removes it. */
export const RATE_LIMIT_TTL_SECONDS = 120;
/** A store call slower than this counts as a store failure (fail open, Q-960). */
export const RATE_LIMIT_TIMEOUT_MS = 1_000;
/**
 * The partition of users who have not chosen a tenant yet (Q-070: only `me` resolves). Tenant
 * ids are UUIDv7, so no tenant has the nil UUID, and these users are still counted.
 */
export const NO_TENANT = '00000000-0000-0000-0000-000000000000';

/** What a request is counted as: a GraphQL request, or a synchronous REST call (REQ-API-015). */
export type RateLimitBucket = 'graphql' | 'sync';

/**
 * CR-091 (WP-809 AC4): requests without credentials (`signInOptions` only) share one window per
 * deployment, as they carry no key, user or tenant to count by; the WAF still limits each client
 * address (Q-694). SPEC-Q-1065
 */
export const SIGN_IN_OPTIONS_PER_MINUTE = 600;

export type RateLimitDecision = { allowed: true } | { allowed: false; retryAfterSeconds: number };

export interface RateLimiter {
  /** Counts one request of `principal`; never rejects. */
  check(principal: Principal, bucket: RateLimitBucket): Promise<RateLimitDecision>;
}

/** One EMF JSON line per metric, as the worker writes them. */
export type RateLimitMetricsSink = (line: string) => void;

export interface RateLimiterDeps {
  tracking: Pick<TrackingStore, 'incrementState'>;
  clock: Clock;
  limits: RateLimitSettings;
  /** Principal kind, tenant and error code only: never an id of a key, a user or content. */
  logger: Logger;
  metrics: RateLimitMetricsSink;
  /** Default `RATE_LIMIT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Anonymous requests per minute for the deployment; default `SIGN_IN_OPTIONS_PER_MINUTE`. */
  anonymousPerMinute?: number;
}

type PrincipalKind = 'api-key' | 'user' | 'anonymous';

/** The window entry of one principal, bucket and minute, and the seconds to the next window. */
export function rateLimitWindow(
  principal: Principal,
  bucket: RateLimitBucket,
  now: Date,
): { tenantId: string; key: string; principalKind: PrincipalKind; retryAfterSeconds: number } {
  // A key principal always has its id; without one it is counted as its creator, still limited.
  const principalKind: PrincipalKind =
    principal.kind === 'anonymous'
      ? 'anonymous'
      : principal.kind === 'api-key' && principal.apiKeyId !== undefined
        ? 'api-key'
        : 'user';
  const id =
    principalKind === 'api-key'
      ? principal.apiKeyId
      : principalKind === 'anonymous'
        ? 'all'
        : principal.userId;
  const minute = now.toISOString().slice(0, 16).replace(/[-T:]/g, '');
  const prefix = bucket === 'sync' ? 'sync:' : '';
  const intoMinuteMs = now.getTime() % 60_000;
  return {
    tenantId: principal.tenantId ?? NO_TENANT,
    key: `${prefix}${principalKind}:${id}:${minute}`,
    principalKind,
    retryAfterSeconds: Math.min(60, Math.max(1, Math.ceil((60_000 - intoMinuteMs) / 1000))),
  };
}

/** A store call past its timeout. */
class LimiterTimeout extends Error {}

function emfLine(clock: Clock, name: string, principalKind: PrincipalKind): string {
  return JSON.stringify({
    _aws: {
      Timestamp: clock.now().getTime(),
      CloudWatchMetrics: [
        {
          Namespace: 'Spur',
          // Never a key id or user id: those would make one series per caller.
          Dimensions: [['principalKind']],
          Metrics: [{ Name: name, Unit: 'Count' }],
        },
      ],
    },
    principalKind,
    [name]: 1,
  });
}

/**
 * The limiter of REQ-API-014: one `incrementState` with `max` = the limit per request. The count
 * is exact, so N parallel requests with R left in the window admit exactly min(N, R) (AC3, no
 * slack). Only a store failure, timeout or throttling lets a request through uncounted.
 */
export function createRateLimiter(deps: RateLimiterDeps): RateLimiter {
  const timeoutMs = deps.timeoutMs ?? RATE_LIMIT_TIMEOUT_MS;
  const limitOf = (bucket: RateLimitBucket, principal: Principal) =>
    principal.kind === 'anonymous'
      ? (deps.anonymousPerMinute ?? SIGN_IN_OPTIONS_PER_MINUTE)
      : bucket === 'sync'
        ? deps.limits.syncPerMinute
        : deps.limits.graphqlPerMinute;

  /** `work`, or LimiterTimeout after `timeoutMs`; a late rejection has nobody waiting for it. */
  async function within<T>(work: Promise<T>): Promise<T> {
    work.catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        work,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new LimiterTimeout()), timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    async check(principal, bucket) {
      const window = rateLimitWindow(principal, bucket, deps.clock.now());
      try {
        const answer = await within(
          deps.tracking.incrementState(window.tenantId, RATE_LIMIT_NAMESPACE, window.key, {
            by: 1,
            max: limitOf(bucket, principal),
            ttlSeconds: RATE_LIMIT_TTL_SECONDS,
          }),
        );
        if (answer.incremented) return { allowed: true };
        deps.logger.info('rate limited', {
          tenantId: window.tenantId,
          principalKind: window.principalKind,
          bucket,
        });
        deps.metrics(emfLine(deps.clock, 'RateLimited', window.principalKind));
        return { allowed: false, retryAfterSeconds: window.retryAfterSeconds };
      } catch (error) {
        // Q-960: an outage of the limiter never stops the API. The code only, never a message,
        // which could name a table or an endpoint.
        const errorCode =
          error instanceof LimiterTimeout ? 'TIMEOUT' : isSpurError(error) ? error.code : 'UNKNOWN';
        deps.logger.warn('rate limiter unavailable', {
          tenantId: window.tenantId,
          principalKind: window.principalKind,
          bucket,
          errorCode,
        });
        deps.metrics(emfLine(deps.clock, 'RateLimiterUnavailable', window.principalKind));
        return { allowed: true };
      }
    },
  };
}

/**
 * The one function the REST entry points call after authentication (WP-801 deliverable 2, for
 * WP-821): `null` when the call may go on, otherwise the `429` answer with `Retry-After`.
 */
export async function enforceRateLimit(
  limiter: RateLimiter,
  principal: Principal,
  bucket: RateLimitBucket = 'sync',
): Promise<Response | null> {
  const decision = await limiter.check(principal, bucket);
  if (decision.allowed) return null;
  const { retryAfterSeconds } = decision;
  return new Response(
    JSON.stringify({ code: 'RATE_LIMITED', message: RATE_LIMITED_MESSAGE, retryAfterSeconds }),
    {
      status: 429,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store',
        'retry-after': String(retryAfterSeconds),
      },
    },
  );
}
