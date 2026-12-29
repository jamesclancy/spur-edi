import { describe, expect, it } from 'vitest';
import {
  RATE_LIMIT_DEFAULTS,
  rateLimitEnvSchema,
  rateLimitSettingsOf,
} from '../src/rate-limits.ts';

describe('WP-801 REQ-API-014 Q-960 rate limit settings', () => {
  it('REQ-API-014 defaults to 600 GraphQL requests and 60 sync calls per minute', () => {
    expect(rateLimitSettingsOf(rateLimitEnvSchema.parse({}))).toEqual({
      graphqlPerMinute: 600,
      syncPerMinute: 60,
    });
    expect(RATE_LIMIT_DEFAULTS).toEqual({ graphqlPerMinute: 600, syncPerMinute: 60 });
  });

  it('REQ-API-014 reads both limits from the environment', () => {
    const env = rateLimitEnvSchema.parse({
      SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE: '1200',
      SPUR_RATE_LIMIT_SYNC_PER_MINUTE: '5',
    });
    expect(rateLimitSettingsOf(env)).toEqual({ graphqlPerMinute: 1200, syncPerMinute: 5 });
  });

  it.each(['0', '-1', '1.5', 'many'])('REQ-API-014 refuses a limit of %s', (value) => {
    expect(
      rateLimitEnvSchema.safeParse({ SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE: value }).success,
    ).toBe(false);
    expect(rateLimitEnvSchema.safeParse({ SPUR_RATE_LIMIT_SYNC_PER_MINUTE: value }).success).toBe(
      false,
    );
  });
});
