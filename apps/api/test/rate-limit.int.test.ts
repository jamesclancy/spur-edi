import { randomUUID } from 'node:crypto';
import {
  bootstrapTrackingTable,
  createDynamoTrackingStore,
  createLocalDynamoClient,
  parseLocalStackEnv,
} from '@spur/adapters-aws';
import { TestClock } from '@spur/adapters-local';
import type { Principal } from '@spur/graphql';
import type { TrackingStore } from '@spur/ports';
import { beforeAll, describe, expect, inject, it } from 'vitest';
import { createRateLimiter, RATE_LIMIT_NAMESPACE, rateLimitWindow } from '../src/rate-limit.ts';
import { captureLogger } from './fakes.ts';

// WP-801 test plan: the conditional increment against DynamoDB Local on a random host port.

const env = inject('env');
const clock = new TestClock('2026-12-21T09:00:10.000Z');
const TENANT = '01940000-0000-7000-8000-000000000001';
const key = (id: string): Principal => ({
  kind: 'api-key',
  userId: '01940000-0000-7000-8000-000000000101',
  tenantId: TENANT,
  role: 'viewer',
  apiKeyId: id,
});

let tracking: TrackingStore;

beforeAll(async () => {
  const local = parseLocalStackEnv({
    SPUR_DYNAMODB_ENDPOINT: env.dynamoEndpoint,
    SPUR_AWS_REGION: 'local',
  });
  const tableName = `spur-ratelimit-${randomUUID()}`;
  await bootstrapTrackingTable(createLocalDynamoClient(local), tableName);
  tracking = createDynamoTrackingStore({
    tableName,
    clientConfig: {
      endpoint: env.dynamoEndpoint,
      region: 'local',
      // DynamoDB Local accepts any credentials; these are placeholders, not secrets.
      credentials: { accessKeyId: 'local', secretAccessKey: 'local' },
    },
    clock,
  });
});

describe('WP-801 AC3 REQ-API-014 conditional increment on DynamoDB Local', () => {
  const limiterAt = (limit: number) => {
    const logger = captureLogger();
    const limiter = createRateLimiter({
      tracking,
      clock,
      limits: { graphqlPerMinute: limit, syncPerMinute: 60 },
      logger,
      metrics: () => {},
      // Generous: a loaded machine must not turn into fail-open here.
      timeoutMs: 30_000,
    });
    return { limiter, logger };
  };

  it('AC3 CR-095 300 parallel requests at a limit of 100 admit exactly 100, never CONFLICT', async () => {
    const { limiter, logger } = limiterAt(100);
    const principal = key(randomUUID());
    const decisions = await Promise.all(
      Array.from({ length: 300 }, () => limiter.check(principal, 'graphql')),
    );
    expect(decisions.filter((d) => d.allowed)).toHaveLength(100);
    expect(logger.lines.map((l) => l.message)).not.toContain('rate limiter unavailable');
    const window = rateLimitWindow(principal, 'graphql', clock.now());
    const entry = await tracking.getState(TENANT, RATE_LIMIT_NAMESPACE, window.key);
    expect(entry?.value).toBe(100);
    expect(entry?.expiresAt).toBe(new Date(clock.now().getTime() + 120_000).toISOString());
  });

  it('AC3 50 parallel requests at the limit edge admit exactly the remainder', async () => {
    const { limiter } = limiterAt(100);
    const principal = key(randomUUID());
    for (let i = 0; i < 90; i++) await limiter.check(principal, 'graphql');
    const decisions = await Promise.all(
      Array.from({ length: 50 }, () => limiter.check(principal, 'graphql')),
    );
    expect(decisions.filter((d) => d.allowed)).toHaveLength(10);
  });

  it('AC3 REQ-API-014 a burst of 150 parallel requests well under the limit is all admitted', async () => {
    const { limiter, logger } = limiterAt(100_000);
    const principal = key(randomUUID());
    const decisions = await Promise.all(
      Array.from({ length: 150 }, () => limiter.check(principal, 'graphql')),
    );
    expect(decisions.filter((d) => d.allowed)).toHaveLength(150);
    expect(logger.lines.map((l) => l.message)).not.toContain('rate limiter unavailable');
    const window = rateLimitWindow(principal, 'graphql', clock.now());
    expect((await tracking.getState(TENANT, RATE_LIMIT_NAMESPACE, window.key))?.value).toBe(150);
  });

  it('AC1 the next window accepts again', async () => {
    const limiter = createRateLimiter({
      tracking,
      clock,
      limits: { graphqlPerMinute: 1, syncPerMinute: 1 },
      logger: captureLogger(),
      metrics: () => {},
    });
    const principal = key(randomUUID());
    expect((await limiter.check(principal, 'graphql')).allowed).toBe(true);
    expect((await limiter.check(principal, 'graphql')).allowed).toBe(false);
    clock.advanceSeconds(60);
    expect((await limiter.check(principal, 'graphql')).allowed).toBe(true);
  });
});
