import { randomUUID } from 'node:crypto';
import { rm } from 'node:fs/promises';
import * as aws from '@spur/adapters-aws';
import { makeConfig } from '@spur/ports/contract';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { stackEnv } from '../../../../packages/adapters-aws/test/int/stack-env.ts';
// AC5 needs both processes' code against one stack; the API app has no stack job of its own.
import { createLocalApiAdapters } from '../../../api/src/local-adapters.ts';
import { buildLocalRuntime } from '../../src/local/index.ts';
import { silentLog } from '../local/support.ts';

vi.mock('@spur/adapters-aws', async (original) => {
  const actual = await original<typeof import('@spur/adapters-aws')>();
  return { ...actual, createLocalStackAdapters: vi.fn(actual.createLocalStackAdapters) };
});

const TENANT = '0190a000-0000-7000-8000-000000000001';
const WINDOW = { from: '2000-01-01T00:00:00.000Z', to: '2100-01-01T00:00:00.000Z' };

function env(): Record<string, string> {
  const source = stackEnv({ SPUR_RUNTIME: 'local', SPUR_SQS_WAIT_SECONDS: '1' });
  onTestFinished(() => rm(source.SPUR_SECRETS_FILE ?? '', { force: true }));
  return source;
}

/** The set the last createLocalStackAdapters call built. */
async function lastSet(): Promise<aws.LocalStackAdapterSet> {
  const { results } = vi.mocked(aws.createLocalStackAdapters).mock;
  const result = results.at(-1);
  if (result?.type !== 'return') throw new Error('no set built');
  return result.value;
}

const newFile = () =>
  ({
    id: randomUUID(),
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: randomUUID(),
  }) as const;

describe('local tracking hook on the compose stack (Q-280)', () => {
  it("Q-280 AC4 the local worker runtime uses the set's own stores and indexes its writes", async () => {
    const runtime = await buildLocalRuntime('local', env(), { logger: silentLog });
    onTestFinished(() => runtime.close());
    const set = await lastSet();
    expect(runtime.adapters.tracking).toBe(set.tracking);
    expect(runtime.adapters.configSnapshots).toBe(set.configSnapshots);
    const file = newFile();
    await runtime.adapters.tracking.createArtifact(TENANT, file);
    await runtime.indexer.idle();
    const page = await runtime.adapters.search.query(TENANT, WINDOW, {});
    expect(page.items.map((d) => d.id)).toContain(file.id);
  });

  it("Q-280 AC4 the local API adapters use the set's own stores and index their writes", async () => {
    const api = await createLocalApiAdapters('local', env(), silentLog);
    onTestFinished(() => api.close());
    const set = await lastSet();
    expect(api.adapters.tracking).toBe(set.tracking);
    expect(api.adapters.configSnapshots).toBe(set.configSnapshots);
    const file = newFile();
    await api.adapters.tracking.createArtifact(TENANT, file);
    await api.indexer.idle();
    const page = await api.adapters.search.query(TENANT, WINDOW, {});
    expect(page.items.map((d) => d.id)).toContain(file.id);
  });

  it('Q-280 AC5 REQ-ARC-006 a snapshot the local API publishes is read by the local worker', async () => {
    const source = env();
    const api = await createLocalApiAdapters('local', source, silentLog);
    onTestFinished(() => api.close());
    const worker = await buildLocalRuntime('local', source, { logger: silentLog });
    onTestFinished(() => worker.close());
    const snapshot = makeConfig(TENANT, 'q-280');
    const version = await api.adapters.configSnapshots.publish(TENANT, snapshot);
    expect(await worker.adapters.configSnapshots.current(TENANT)).toEqual({ ...snapshot, version });
  });
});
