import { z } from 'zod';

/** Q-960 defaults: requests per principal in one fixed one-minute window (REQ-API-014). */
export const RATE_LIMIT_DEFAULTS = {
  /** GraphQL requests per API key, and per user and tenant. */
  graphqlPerMinute: 600,
  /** Synchronous validate and translate calls per principal (REQ-API-015). */
  syncPerMinute: 60,
} as const;

/** The limits the API enforces, one per counted request kind. */
export interface RateLimitSettings {
  graphqlPerMinute: number;
  syncPerMinute: number;
}

/** A positive whole number of requests per minute, read from an environment string. */
const perMinute = (fallback: number) =>
  z.coerce.number().int().positive().max(1_000_000).default(fallback);

/**
 * The deployment settings of REQ-API-014 (WP-801 deliverable 3), as environment variables. The
 * API entry points spread this shape into their environment schema, so it is parsed at start.
 */
export const rateLimitEnvShape = {
  SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE: perMinute(RATE_LIMIT_DEFAULTS.graphqlPerMinute),
  SPUR_RATE_LIMIT_SYNC_PER_MINUTE: perMinute(RATE_LIMIT_DEFAULTS.syncPerMinute),
};

export const rateLimitEnvSchema = z.object(rateLimitEnvShape);
export type RateLimitEnv = z.infer<typeof rateLimitEnvSchema>;

/** The settings of a parsed environment. */
export function rateLimitSettingsOf(env: RateLimitEnv): RateLimitSettings {
  return {
    graphqlPerMinute: env.SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE,
    syncPerMinute: env.SPUR_RATE_LIMIT_SYNC_PER_MINUTE,
  };
}
