import { createServer } from 'node:net';
import * as local from '@spur/adapters-local';
import { describe, expect, it, vi } from 'vitest';
import { parseApiEnv } from '../src/config.ts';
import { createLocalApiAdapters } from '../src/local-adapters.ts';
import { startLocalApi } from '../src/wiring.ts';
import { captureLogger } from './fakes.ts';

vi.mock('@spur/adapters-local', async (original) => {
  const actual = await original<typeof import('@spur/adapters-local')>();
  return { ...actual, createAdapters: vi.fn(actual.createAdapters) };
});

const TENANT = '01900000-0000-7000-8000-000000000001';
const DOWN_DB = 'postgres://spur_app:dev-only@127.0.0.1:1/spur';

async function closedEndpoint(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

describe('local API adapters (WP-310)', () => {
  it('WP-310 section 4 the tracking store of the local API hands its changes to the indexer', async () => {
    const local = await createLocalApiAdapters('memory', {}, captureLogger());
    const { tracking, search } = local.adapters;
    await tracking.createArtifact(TENANT, {
      id: '01900000-0000-7000-8000-0000000000a1',
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: '01900000-0000-7000-8000-0000000000b1',
    });
    await local.close();
    const page = await search.query(
      TENANT,
      { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' },
      {},
    );
    expect(page.items.map((d) => d.id)).toEqual(['01900000-0000-7000-8000-0000000000a1']);
  });

  it("Q-280 AC4 the memory API adapters use the set's own tracking and snapshot stores", async () => {
    const created = vi.mocked(local.createAdapters);
    created.mockClear();
    const api = await createLocalApiAdapters('memory', {}, captureLogger());
    const set = created.mock.results[0]?.value as local.LocalAdapterSet;
    expect(created).toHaveBeenCalledTimes(1);
    expect(api.adapters.tracking).toBe(set.tracking);
    expect(api.adapters.configSnapshots).toBe(set.configSnapshots);
    await api.adapters.tracking.createArtifact(TENANT, {
      id: '01900000-0000-7000-8000-0000000000a2',
      kind: 'file',
      direction: 'in',
      stage: 'received',
      runId: '01900000-0000-7000-8000-0000000000b2',
    });
    await api.indexer.idle();
    const page = await api.adapters.search.query(
      TENANT,
      { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' },
      {},
    );
    expect(page.items.map((d) => d.id)).toEqual(['01900000-0000-7000-8000-0000000000a2']);
    await api.close();
  });

  it('AC6 REQ-ARC-002 SPUR_RUNTIME=local with a missing service fails at start naming it', async () => {
    const down = await closedEndpoint();
    const start = startLocalApi(
      {
        SPUR_DATABASE_URL: DOWN_DB,
        SPUR_RUNTIME: 'local',
        SPUR_DYNAMODB_ENDPOINT: down,
        SPUR_S3_ENDPOINT: down,
        SPUR_SQS_ENDPOINT: down,
        SPUR_OPENSEARCH_URL: down,
      },
      captureLogger(),
    );
    await expect(start).rejects.toThrow(/DynamoDB Local.*SPUR_DYNAMODB_ENDPOINT/);
  });

  it('WP-310 startLocalApi under memory serves health checks and closes', async () => {
    const api = await startLocalApi({ SPUR_DATABASE_URL: DOWN_DB }, captureLogger());
    try {
      expect((await api.yoga.fetch('http://api/healthz')).status).toBe(200);
    } finally {
      await api.close();
    }
  });
});

/** Names a clock offset or fake time variable could have. */
const CLOCK_VARIABLE = /CLOCK|OFFSET|FAKE_?TIME|TIME_?SHIFT|NOW/;

describe('local API clock (WP-310c, CR-037 decision point 2)', () => {
  it('WP-310c AC1 REQ-CON-006 the memory API adapters and their indexer use a clock passed in', async () => {
    const clock = new local.TestClock('2026-06-01T11:00:00.000Z');
    const api = await createLocalApiAdapters('memory', {}, captureLogger(), { clock });
    try {
      expect(api.adapters.clock).toBe(clock);
      const artifact = await api.adapters.tracking.createArtifact(TENANT, {
        id: '01900000-0000-7000-8000-0000000000a3',
        kind: 'file',
        direction: 'in',
        stage: 'received',
        runId: '01900000-0000-7000-8000-0000000000b3',
      });
      expect(artifact.createdAt).toBe('2026-06-01T11:00:00.000Z');
    } finally {
      await api.close();
    }
  });

  it('WP-310c AC1 startLocalApi passes its clock option to the local adapters', async () => {
    const clock = new local.TestClock('2026-06-01T11:00:00.000Z');
    const api = await startLocalApi({ SPUR_DATABASE_URL: DOWN_DB }, captureLogger(), { clock });
    try {
      expect(api.adapters.clock).toBe(clock);
    } finally {
      await api.close();
    }
  });

  it('WP-310c AC4 without a clock option the API adapters keep the system clock', async () => {
    const api = await startLocalApi({ SPUR_DATABASE_URL: DOWN_DB }, captureLogger());
    try {
      expect(api.adapters.clock).toBeInstanceOf(local.SystemClock);
    } finally {
      await api.close();
    }
  });

  it('WP-310c no API environment variable sets a clock offset', async () => {
    const env = parseApiEnv({
      SPUR_DATABASE_URL: DOWN_DB,
      SPUR_CLOCK_OFFSET_MS: '3600000',
      SPUR_FAKE_NOW: '2030-01-01T00:00:00.000Z',
    });
    expect(Object.keys(env).filter((k) => CLOCK_VARIABLE.test(k))).toEqual([]);
    const api = await startLocalApi(
      { SPUR_DATABASE_URL: DOWN_DB, SPUR_CLOCK_OFFSET_MS: '3600000' },
      captureLogger(),
    );
    try {
      expect(Math.abs(api.adapters.clock.now().getTime() - Date.now())).toBeLessThan(60_000);
    } finally {
      await api.close();
    }
  });
});
