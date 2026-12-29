import { rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import type { DocumentJob } from '@spur/domain';
import { SpurError } from '@spur/domain';
import { describeConfigSnapshots, eventually, makeJob, readAll } from '@spur/ports/contract';
import type { TrackingChangeRecord } from '@spur/search';
import { afterEach, describe, expect, it } from 'vitest';
import {
  createLocalStackAdapters,
  type LocalStackAdapterSet,
  type LocalStackOptions,
} from '../../src/index.ts';
import { stackEnv } from './stack-env.ts';

// WP-313 AC5 against the compose services (Testcontainers, random host ports).

const open: { set: LocalStackAdapterSet; secrets: string }[] = [];

async function start(
  env = stackEnv(),
  options: LocalStackOptions = {},
): Promise<LocalStackAdapterSet> {
  const set = await createLocalStackAdapters(env, options);
  open.push({ set, secrets: env.SPUR_SECRETS_FILE ?? '' });
  return set;
}

afterEach(async () => {
  for (const { set, secrets } of open.splice(0)) {
    await set.close();
    await rm(secrets, { force: true });
  }
});

/** An endpoint on a port nothing listens on. */
async function closedEndpoint(): Promise<string> {
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  await new Promise((resolve) => server.close(resolve));
  if (address === null || typeof address === 'string') throw new Error('no port');
  return `http://127.0.0.1:${address.port}`;
}

describeConfigSnapshots('local set, on S3 and DynamoDB Local', async () => ({
  snapshots: (await start()).configSnapshots,
}));

describe('createLocalStackAdapters (WP-313)', () => {
  const TENANT = '0190a000-0000-7000-8000-000000000001';

  it('REQ-ARC-002 AC5 builds every port and each one works', async () => {
    const env = stackEnv();
    const set = await start(env);
    const { close: _close, ...ports } = set;
    expect(Object.keys(ports).sort()).toEqual([
      'blobs',
      'clock',
      'configSnapshots',
      'consumer',
      'mailer',
      'queue',
      'schedules',
      'scripts',
      'search',
      'secrets',
      'tokens',
      'tracking',
    ]);

    await set.blobs.put('t/a/in/1', new Uint8Array([1, 2]), {
      tenantId: TENANT,
      artifactId: 'a1',
      contentType: 'application/edi',
    });
    expect(await readAll(await set.blobs.get('t/a/in/1'))).toEqual(new Uint8Array([1, 2]));
    const window = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-31T00:00:00.000Z' };
    expect(await set.tracking.getArtifact(TENANT, makeJob(1).artifactId)).toBeNull();
    expect((await set.search.query(TENANT, window, { first: 10 })).items).toEqual([]);
    await set.secrets.put('channel/acme', { user: 'u' });
    expect(await set.secrets.get('channel/acme')).toEqual({ user: 'u' });

    expect(Math.abs(set.clock.now().getTime() - Date.now())).toBeLessThan(5_000);
    await set.mailer.send({ to: ['ops@example.com'], subject: 's', text: 't' });
    await expect(set.tokens.verify('unknown')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    const session = await set.scripts.open({
      memoryBytes: 16 * 1024 * 1024,
      cpuMillis: 1_000,
      stackBytes: 256 * 1024,
      maxOutputDocuments: 1,
      maxChainDepth: 1,
      maxStateWrites: 1,
    });
    await session.close();

    // A schedule sends through SQS and the consumer receives it.
    const received: string[] = [];
    const idle = async () => [];
    const stop = await set.consumer.start({
      process: idle,
      flush: idle,
      deliver: idle,
      large: idle,
      webhook: idle,
      ingest: async (batch) => {
        received.push(...batch.map((j) => (j.job as DocumentJob).artifactId));
        return [];
      },
    });
    await set.schedules.upsert('every-second', '* * * * * *', 'UTC', makeJob(5));
    await eventually(() => expect(received).toContain(makeJob(5).artifactId), 10_000);
    await set.schedules.remove('every-second');
    await stop();

    // A second process finds the table, bucket and queues and shares them.
    const second = await start(env);
    expect(await readAll(await second.blobs.get('t/a/in/1'))).toEqual(new Uint8Array([1, 2]));
  });

  it('REQ-ARC-002 AC5 processes starting at the same time do not fail each other', async () => {
    const env = stackEnv();
    const sets = await Promise.all(Array.from({ length: 6 }, () => start(env)));
    await sets[0]?.queue.send('flush', [makeJob(1)]);
  });

  it.each([
    ['DynamoDB Local', 'SPUR_DYNAMODB_ENDPOINT'],
    ['S3', 'SPUR_S3_ENDPOINT'],
    ['SQS', 'SPUR_SQS_ENDPOINT'],
    ['OpenSearch', 'SPUR_OPENSEARCH_URL'],
  ])('REQ-ARC-002 AC5 start fails naming %s when it is down', async (service, variable) => {
    const endpoint = await closedEndpoint();
    const error: unknown = await createLocalStackAdapters(stackEnv({ [variable]: endpoint })).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(SpurError);
    const { message, details } = error as SpurError;
    expect(message).toContain(service);
    expect(message).toContain(`${endpoint} (${variable})`);
    expect(details?.problems).toHaveLength(1);
  });
});

describe('createLocalStackAdapters onTrackingChange (Q-280)', () => {
  const TENANT = '0190a000-0000-7000-8000-000000000001';
  const ARTIFACT = {
    id: '0190a000-0000-7000-8000-0000000000a1',
    kind: 'file',
    direction: 'in',
    stage: 'received',
    runId: '0190a000-0000-7000-8000-0000000000b1',
  } as const;

  it('Q-280 AC1 REQ-ARC-002 a create calls the hook once and waits for its promise', async () => {
    const calls: TrackingChangeRecord[][] = [];
    let settled = false;
    const set = await start(stackEnv(), {
      onTrackingChange: async (records) => {
        calls.push(records);
        await new Promise((resolve) => setTimeout(resolve, 200));
        settled = true;
      },
    });
    // Building the set makes no tracking change.
    expect(calls).toEqual([]);
    await set.tracking.createArtifact(TENANT, ARTIFACT);
    expect(settled).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.some((r) => r.eventName === 'INSERT' && r.newImage?.id === ARTIFACT.id)).toBe(
      true,
    );
  });
});
