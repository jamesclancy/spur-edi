import { randomUUID } from 'node:crypto';
import { createMemoryTrackingStore, TestClock } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import { MCP_TOOL_CALL_ACTION, type Principal } from '@spur/graphql';
import type { TrackingStore } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { parseApiEnv } from '../src/config.ts';
import {
  createRateLimiter,
  enforceRateLimit,
  NO_TENANT,
  RATE_LIMIT_NAMESPACE,
  type RateLimiterDeps,
  rateLimitWindow,
} from '../src/rate-limit.ts';
import { buildApi } from '../src/wiring.ts';
import { captureLogger, gql, KEY_IDS, sign, T, testServer, U } from './fakes.ts';

const START = '2026-12-21T09:00:00.000Z';
const DOWN = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';

const keyOf = (id: string, tenantId: string = T.acme): Principal => ({
  kind: 'api-key',
  userId: U.ada,
  tenantId,
  role: 'viewer',
  apiKeyId: id,
});
const userOf = (id: string, tenantId: string | null = T.acme): Principal => ({
  kind: 'user',
  userId: id,
  tenantId,
  role: tenantId === null ? null : 'admin',
});

function limiter(
  options: Partial<Omit<RateLimiterDeps, 'tracking'>> & {
    tracking?: TrackingStore;
    limit?: number;
    sync?: number;
  } = {},
) {
  const clock = options.clock ?? new TestClock(START);
  const tracking: TrackingStore = options.tracking ?? createMemoryTrackingStore({ clock });
  const logger = captureLogger();
  const metrics: string[] = [];
  const rateLimiter = createRateLimiter({
    tracking,
    clock,
    limits: { graphqlPerMinute: options.limit ?? 600, syncPerMinute: options.sync ?? 60 },
    logger,
    metrics: (line) => metrics.push(line),
    // Generous unless a test is about timeouts: a loaded CI machine must not turn into fail-open.
    timeoutMs: options.timeoutMs ?? 60_000,
  });
  return { rateLimiter, clock: clock as TestClock, tracking, logger, metrics };
}

const allowedCount = (decisions: { allowed: boolean }[]) =>
  decisions.filter((d) => d.allowed).length;

describe('WP-801 AC1 REQ-API-014 REQ-API-004 one key over the limit', () => {
  it('AC1 REQ-API-014 the 601st request in one minute is refused until the next window', async () => {
    const { rateLimiter, clock } = limiter();
    const key = keyOf(KEY_IDS.viewerByAdmin);
    clock.set('2026-12-21T09:00:15.000Z');
    for (let i = 0; i < 600; i++) {
      expect((await rateLimiter.check(key, 'graphql')).allowed).toBe(true);
    }
    clock.set('2026-12-21T09:00:20.250Z');
    expect(await rateLimiter.check(key, 'graphql')).toEqual({
      allowed: false,
      retryAfterSeconds: 40,
    });
    clock.set('2026-12-21T09:01:00.000Z');
    expect((await rateLimiter.check(key, 'graphql')).allowed).toBe(true);
  });

  it('AC1 REQ-API-004 the GraphQL answer is RATE_LIMITED with an integer retryAfterSeconds', async () => {
    const { rateLimiter, clock } = limiter({ limit: 3 });
    const { yoga, repo } = testServer({ rateLimiter });
    const headers = { 'x-api-key': repo.rawKeys.viewerByAdmin };
    const query = '{ partners { edges { node { code } } } }';
    for (let i = 0; i < 3; i++) {
      const { body } = await gql(yoga, query, headers);
      expect(body.errors).toBeUndefined();
    }
    const response = await yoga.fetch('http://api.test/graphql', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ query }),
    });
    const status = response.status;
    // biome-ignore lint/suspicious/noExplicitAny: the result is read dynamically
    const body = (await response.json()) as any;
    expect(body.data).toBeUndefined();
    expect(body.errors).toHaveLength(1);
    const extensions = body.errors[0].extensions;
    expect(extensions.code).toBe('RATE_LIMITED');
    expect(Number.isInteger(extensions.retryAfterSeconds)).toBe(true);
    expect(extensions.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(extensions.retryAfterSeconds).toBeLessThanOrEqual(60);
    expect(status).toBe(429);
    expect(response.headers.get('retry-after')).toBe(String(extensions.retryAfterSeconds));
    // `http` tells Yoga the status and header; it is never sent.
    expect(extensions.http).toBeUndefined();
    clock.advanceSeconds(60);
    const next = await gql(yoga, query, headers);
    expect(next.body.errors).toBeUndefined();
  });

  it('AC1 REQ-API-014 retryAfterSeconds is the time to the next window, 1 to 60', () => {
    const key = keyOf(KEY_IDS.viewerByAdmin);
    const at = (iso: string) => rateLimitWindow(key, 'graphql', new Date(iso)).retryAfterSeconds;
    expect(at('2026-12-21T09:00:00.000Z')).toBe(60);
    expect(at('2026-12-21T09:00:59.999Z')).toBe(1);
    expect(at('2026-12-21T09:00:30.500Z')).toBe(30);
  });

  it('REQ-API-014 the window key is sys.ratelimit / <principal kind>:<id>:<yyyymmddhhmm>', () => {
    const now = new Date('2026-12-21T09:07:42.000Z');
    expect(rateLimitWindow(keyOf(KEY_IDS.viewerByAdmin), 'graphql', now)).toMatchObject({
      tenantId: T.acme,
      key: `api-key:${KEY_IDS.viewerByAdmin}:202612210907`,
    });
    expect(rateLimitWindow(userOf(U.bob, T.globex), 'graphql', now)).toMatchObject({
      tenantId: T.globex,
      key: `user:${U.bob}:202612210907`,
    });
    expect(rateLimitWindow(userOf(U.bob, T.globex), 'sync', now).key).toBe(
      `sync:user:${U.bob}:202612210907`,
    );
    // Q-070: before a tenant is chosen a user is still counted, in a partition no tenant has.
    expect(rateLimitWindow(userOf(U.bob, null), 'graphql', now).tenantId).toBe(NO_TENANT);
  });
});

describe('WP-801 AC2 REQ-API-014 separate budgets', () => {
  it('AC2 two keys of one tenant are counted separately', async () => {
    const { rateLimiter } = limiter({ limit: 2 });
    const a = keyOf(KEY_IDS.viewerByAdmin);
    const b = keyOf(KEY_IDS.adminByAdmin);
    for (let i = 0; i < 2; i++) expect((await rateLimiter.check(a, 'graphql')).allowed).toBe(true);
    expect((await rateLimiter.check(a, 'graphql')).allowed).toBe(false);
    expect((await rateLimiter.check(b, 'graphql')).allowed).toBe(true);
  });

  it('AC2 one user in two tenants is counted separately', async () => {
    const { rateLimiter } = limiter({ limit: 2 });
    for (let i = 0; i < 2; i++) {
      expect((await rateLimiter.check(userOf(U.ada, T.acme), 'graphql')).allowed).toBe(true);
    }
    expect((await rateLimiter.check(userOf(U.ada, T.acme), 'graphql')).allowed).toBe(false);
    expect((await rateLimiter.check(userOf(U.ada, T.globex), 'graphql')).allowed).toBe(true);
    expect((await rateLimiter.check(userOf(U.bob, T.acme), 'graphql')).allowed).toBe(true);
  });

  it('AC2 a key is not counted against its creator, and sync calls have their own limit', async () => {
    const { rateLimiter } = limiter({ limit: 2, sync: 1 });
    const key = keyOf(KEY_IDS.viewerByAdmin);
    for (let i = 0; i < 2; i++)
      expect((await rateLimiter.check(key, 'graphql')).allowed).toBe(true);
    expect((await rateLimiter.check(userOf(U.ada), 'graphql')).allowed).toBe(true);
    expect((await rateLimiter.check(key, 'sync')).allowed).toBe(true);
    expect((await rateLimiter.check(key, 'sync')).allowed).toBe(false);
  });
});

describe('WP-801 AC3 REQ-API-014 CR-095 concurrent requests', () => {
  const burst = (
    rateLimiter: { check: (p: Principal, b: 'graphql') => Promise<{ allowed: boolean }> },
    n: number,
  ) =>
    Promise.all(
      Array.from({ length: n }, () => rateLimiter.check(keyOf(KEY_IDS.viewerByAdmin), 'graphql')),
    );

  it('AC3 50 parallel requests at the limit edge admit exactly the remainder, without CONFLICT', async () => {
    const { rateLimiter, logger } = limiter({ limit: 600 });
    for (let i = 0; i < 590; i++) await rateLimiter.check(keyOf(KEY_IDS.viewerByAdmin), 'graphql');
    const decisions = await burst(rateLimiter, 50);
    // No slack: the atomic increment admits exactly what is left of the window.
    expect(allowedCount(decisions)).toBe(10);
    expect(logger.lines.map((l) => l.message)).not.toContain('rate limiter unavailable');
  });

  it('AC3 300 parallel requests at a limit of 100 admit exactly 100', async () => {
    const { rateLimiter, tracking } = limiter({ limit: 100 });
    expect(allowedCount(await burst(rateLimiter, 300))).toBe(100);
    const window = rateLimitWindow(keyOf(KEY_IDS.viewerByAdmin), 'graphql', new Date(START));
    const entry = await tracking.getState(window.tenantId, RATE_LIMIT_NAMESPACE, window.key);
    expect(entry?.value).toBe(100);
  });

  it('AC3 REQ-API-014 50 parallel requests well under the limit are all admitted and counted', async () => {
    const { rateLimiter, tracking } = limiter({ limit: 600 });
    expect(allowedCount(await burst(rateLimiter, 50))).toBe(50);
    const window = rateLimitWindow(keyOf(KEY_IDS.viewerByAdmin), 'graphql', new Date(START));
    const entry = await tracking.getState(window.tenantId, RATE_LIMIT_NAMESPACE, window.key);
    expect(entry?.value).toBe(50);
  });
});

describe('WP-801 AC4 Q-960 the limiter fails open', () => {
  const failing = (incrementState: TrackingStore['incrementState']) =>
    ({ incrementState }) as unknown as TrackingStore;

  it('AC4 a tracking store failure serves the request, logs it and counts RateLimiterUnavailable', async () => {
    const { rateLimiter, logger, metrics } = limiter({
      tracking: failing(async () => {
        throw new SpurError('INTERNAL', 'DynamoDB unavailable at arn:aws:dynamodb:secret-table');
      }),
    });
    expect(await rateLimiter.check(keyOf(KEY_IDS.viewerByAdmin), 'graphql')).toEqual({
      allowed: true,
    });
    const line = logger.lines.find((l) => l.message === 'rate limiter unavailable');
    expect(line?.data).toMatchObject({
      principalKind: 'api-key',
      tenantId: T.acme,
      errorCode: 'INTERNAL',
    });
    expect(JSON.stringify(logger.lines)).not.toContain('secret-table');
    expect(metrics).toHaveLength(1);
    const emf = JSON.parse(metrics[0] as string);
    expect(emf._aws.CloudWatchMetrics[0].Metrics[0].Name).toBe('RateLimiterUnavailable');
    expect(emf.RateLimiterUnavailable).toBe(1);
    expect(emf.principalKind).toBe('api-key');
  });

  it('AC4 a tracking store that does not answer in time serves the request', async () => {
    const { rateLimiter, logger, metrics } = limiter({
      timeoutMs: 20,
      tracking: failing(() => new Promise(() => {})),
    });
    expect(await rateLimiter.check(userOf(U.ada), 'graphql')).toEqual({ allowed: true });
    expect(logger.lines.find((l) => l.message === 'rate limiter unavailable')?.data).toMatchObject({
      errorCode: 'TIMEOUT',
    });
    expect(metrics.some((m) => m.includes('RateLimiterUnavailable'))).toBe(true);
  });

  it('AC4 a throttled store serves the request, logged and counted', async () => {
    const { rateLimiter, logger, metrics } = limiter({
      tracking: failing(async () => {
        throw new SpurError('INTERNAL', 'ProvisionedThroughputExceededException');
      }),
    });
    expect(await rateLimiter.check(userOf(U.ada), 'graphql')).toEqual({ allowed: true });
    expect(logger.lines.find((l) => l.message === 'rate limiter unavailable')?.data).toMatchObject({
      errorCode: 'INTERNAL',
    });
    expect(JSON.stringify(logger.lines)).not.toContain('Provisioned');
    expect(metrics.some((m) => m.includes('RateLimiterUnavailable'))).toBe(true);
  });

  it('AC4 the GraphQL request is answered while the store is down', async () => {
    const { rateLimiter } = limiter({
      limit: 1,
      tracking: failing(async () => {
        throw new Error('socket hang up');
      }),
    });
    const { yoga, repo } = testServer({ rateLimiter });
    const headers = { 'x-api-key': repo.rawKeys.viewerByAdmin };
    for (let i = 0; i < 3; i++) {
      const { body } = await gql(yoga, '{ partners { edges { node { code } } } }', headers);
      expect(body.errors).toBeUndefined();
    }
  });
});

describe('WP-801 AC5 REQ-API-014 nothing sensitive is stored, logged or measured', () => {
  it('AC5 the state entry, log lines and metrics hold no content, secret or email', async () => {
    const { rateLimiter, tracking, logger, metrics } = limiter({ limit: 1 });
    const server = testServer({ rateLimiter });
    const { yoga, repo } = server;
    const secret = repo.rawKeys.viewerByAdmin;
    const query = '{ private_content: partners { edges { node { code } } } }';
    await gql(yoga, query, { 'x-api-key': secret });
    await gql(yoga, query, { 'x-api-key': secret });
    const window = rateLimitWindow(keyOf(KEY_IDS.viewerByAdmin), 'graphql', new Date(START));
    const entry = await tracking.getState(T.acme, RATE_LIMIT_NAMESPACE, window.key);
    expect(entry?.value).toBe(1);
    // Deliverable 1: a two-minute TTL.
    expect(entry?.expiresAt).toBe('2026-12-21T09:02:00.000Z');
    // The server's own log of the same requests, the refused one included.
    expect(server.logger.lines.length).toBeGreaterThan(0);
    const everything = JSON.stringify({
      entry,
      lines: logger.lines,
      serverLines: server.logger.lines,
      metrics,
    });
    for (const forbidden of [secret, 'private_content', 'ada@acme.test', '@']) {
      expect(everything).not.toContain(forbidden);
    }
    // The limiter's lines name the tenant and principal kind, never a key id or user id.
    expect(logger.lines.map((l) => l.message)).toContain('rate limited');
    const limiterLines = JSON.stringify(logger.lines);
    expect(limiterLines).not.toContain(KEY_IDS.viewerByAdmin);
    expect(limiterLines).not.toContain(U.ada);
    expect(metrics).toHaveLength(1);
    const emf = JSON.parse(metrics[0] as string);
    expect(emf._aws.CloudWatchMetrics[0].Dimensions).toEqual([['principalKind']]);
    expect(emf._aws.CloudWatchMetrics[0].Metrics[0].Name).toBe('RateLimited');
    expect(JSON.stringify(emf)).not.toContain(KEY_IDS.viewerByAdmin);
    expect(JSON.stringify(emf)).not.toContain(U.ada);
  });
});

describe('WP-801 WP-815 REQ-MCP-009 REQ-MCP-008 a rate-limited MCP tool call', () => {
  it('REQ-MCP-009 a tool call at the limit is RATE_LIMITED and still writes its mcp.tool_call row', async () => {
    const { rateLimiter } = limiter({ limit: 1 });
    const { yoga, world } = testServer({ rateLimiter });
    const headers = {
      authorization: `Bearer ${await sign()}`,
      'x-spur-tenant': T.acme,
    };
    const query = 'query ListPartners { partners { edges { node { code } } } }';
    const first = randomUUID();
    const refused = randomUUID();
    const ok = await gql(yoga, query, {
      ...headers,
      'spur-mcp-tool': 'list',
      'spur-mcp-call': first,
    });
    expect(ok.body.errors).toBeUndefined();
    const { body, status } = await gql(yoga, query, {
      ...headers,
      'spur-mcp-tool': 'list',
      'spur-mcp-call': refused,
    });
    expect(status).toBe(429);
    expect(body.errors[0].extensions.code).toBe('RATE_LIMITED');
    const rows = (world.data[T.acme]?.auditEvents ?? []).filter(
      (e) => e.action === MCP_TOOL_CALL_ACTION,
    );
    expect(rows.map((e) => [e.entityId, e.after])).toEqual([
      [first, { tool: 'list', operations: ['ListPartners'], outcome: 'ok' }],
      [refused, { tool: 'list', operations: ['ListPartners'], outcome: 'RATE_LIMITED' }],
    ]);
  });
});

describe('WP-801 REQ-API-014 REQ-API-015 the REST answer', () => {
  it('REQ-API-014 enforceRateLimit answers 429 with Retry-After over the limit, null under it', async () => {
    const { rateLimiter, clock } = limiter({ sync: 1 });
    clock.set('2026-12-21T09:00:45.000Z');
    const key = keyOf(KEY_IDS.viewerByAdmin);
    expect(await enforceRateLimit(rateLimiter, key)).toBeNull();
    const refused = await enforceRateLimit(rateLimiter, key);
    expect(refused?.status).toBe(429);
    expect(refused?.headers.get('retry-after')).toBe('15');
    expect(await refused?.json()).toEqual({
      code: 'RATE_LIMITED',
      message: 'Too many requests; try again later',
      retryAfterSeconds: 15,
    });
  });
});

describe('WP-801 AC6 REQ-API-014 the memory runtime', () => {
  it('AC6 settings are parsed at start with the Q-960 defaults', () => {
    expect(parseApiEnv({ SPUR_DATABASE_URL: DOWN })).toMatchObject({
      SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE: 600,
      SPUR_RATE_LIMIT_SYNC_PER_MINUTE: 60,
    });
    expect(() =>
      parseApiEnv({ SPUR_DATABASE_URL: DOWN, SPUR_RATE_LIMIT_SYNC_PER_MINUTE: '0' }),
    ).toThrow(/SPUR_RATE_LIMIT_SYNC_PER_MINUTE/);
  });

  it('AC6 under SPUR_RUNTIME=memory the API counts in its memory tracking store', async () => {
    const api = buildApi(
      { SPUR_DATABASE_URL: DOWN, SPUR_RUNTIME: 'memory', SPUR_RATE_LIMIT_GRAPHQL_PER_MINUTE: '2' },
      captureLogger(),
    );
    try {
      const key = keyOf(KEY_IDS.viewerByAdmin);
      const decisions = [];
      for (let i = 0; i < 3; i++) decisions.push(await api.rateLimiter.check(key, 'graphql'));
      expect(decisions.map((d) => d.allowed)).toEqual([true, true, false]);
      const window = rateLimitWindow(key, 'graphql', api.adapters.clock.now());
      const entry = await api.adapters.tracking.getState(T.acme, RATE_LIMIT_NAMESPACE, window.key);
      expect(entry?.value).toBe(2);
      expect(entry?.expiresAt).toBeDefined();
    } finally {
      await api.close();
    }
  });
});
