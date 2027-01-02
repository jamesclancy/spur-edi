// WP-311 AC3 and AC5: the 15-minute and daily housekeeping passes (section 16 "Operations").
import { randomUUID } from 'node:crypto';
import type { Artifact } from '@spur/ports';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  DEFAULT_RETENTION_DAYS,
  type HousekeepingKind,
  LEASE_SECONDS,
  type RetentionProbe,
  runHousekeeping,
  STALE_QUEUED_SECONDS,
} from '../../src/index.ts';
import { createWorld, newFile, RUN, TENANT, type World } from '../framework/support.ts';
import { housekeepingDeps, type Sent } from './support.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let world: World;
beforeEach(async () => {
  world = await createWorld();
});

const read = async (id: string): Promise<Artifact> =>
  (await world.adapters.tracking.getArtifact(TENANT, id)) as Artifact;

/** A file we sent, awaiting its acknowledgement until `dueInMs` from now. */
async function awaitingAck(dueInMs: number): Promise<string> {
  const id = randomUUID();
  await world.adapters.tracking.createArtifact(TENANT, {
    id,
    kind: 'file',
    direction: 'out',
    stage: 'sent',
    status: 'ok',
    runId: RUN,
    editype: 'x12',
    ackState: 'expected',
    ackDueAt: new Date(world.adapters.clock.now().getTime() + dueInMs).toISOString(),
  });
  return id;
}

describe('every 15 minutes', () => {
  it('REQ-ACK-004 AC3 the 15-minute job runs the overdue sweep and marks due items overdue', async () => {
    const due = await awaitingAck(HOUR);
    const notDue = await awaitingAck(3 * HOUR);
    world.adapters.clock.advanceSeconds(2 * 3600);

    const result = await runHousekeeping(housekeepingDeps(world), 'every15m');
    expect(result).toEqual({
      kind: 'every15m',
      requeued: 0,
      skipped: 0,
      unroutable: 0,
      queuedResent: 0,
      queuedSkipped: 0,
      queuedUnroutable: 0,
      flushResent: 0,
      flushSkipped: 0,
      flushNotDue: 0,
      flushUnknown: 0,
      overdue: 1,
      schedulesSynced: 0,
      schedulesFailed: 0,
    });
    expect(await read(due)).toMatchObject({ ackState: 'overdue', status: 'ok' });
    expect(await read(notDue)).toMatchObject({ ackState: 'expected' });
    expect(world.metrics).toContainEqual(expect.objectContaining({ AckOverdue: 1 }));
  });

  it('REQ-ENG-005 REQ-ACK-004 AC3 one 15-minute run repairs expired leases and overdue acks, and logs its counts', async () => {
    const stuck = await newFile(world);
    await world.adapters.tracking.takeLease(TENANT, stuck, { stage: 'received' }, LEASE_SECONDS);
    const due = await awaitingAck(60_000);
    world.adapters.clock.advanceSeconds(LEASE_SECONDS + 1);

    const sent: Sent[] = [];
    expect(await runHousekeeping(housekeepingDeps(world, sent), 'every15m')).toMatchObject({
      requeued: 1,
      overdue: 1,
    });
    expect(sent.map((s) => [s.queue, s.job.artifactId])).toEqual([['process', stuck]]);
    expect((await read(stuck)).status).toBe('queued');
    expect((await read(due)).ackState).toBe('overdue');
    expect(world.lines).toContainEqual(
      expect.objectContaining({
        level: 'info',
        message: 'housekeeping.done',
        kind: 'every15m',
        requeued: 1,
        overdue: 1,
        failed: 0,
      }),
    );
  });

  it('REQ-ACK-004 AC3 the overdue sweep still runs when the lease sweep fails, and the error is thrown', async () => {
    const due = await awaitingAck(60_000);
    world.adapters.clock.advanceSeconds(120);
    const { tracking } = world.adapters;
    const deps = housekeepingDeps(world, [], {
      tracking: {
        listExpiredLeases: async () => {
          throw new Error('index down');
        },
        listStaleQueued: tracking.listStaleQueued.bind(tracking),
        transitionStatus: tracking.transitionStatus.bind(tracking),
        takeLease: tracking.takeLease.bind(tracking),
        listAckDue: tracking.listAckDue.bind(tracking),
        updateAckState: tracking.updateAckState.bind(tracking),
        appendEvents: tracking.appendEvents.bind(tracking),
        listStaleMergeFiles: tracking.listStaleMergeFiles.bind(tracking),
        getArtifact: tracking.getArtifact.bind(tracking),
        listEvents: tracking.listEvents.bind(tracking),
        getMergeBatch: tracking.getMergeBatch.bind(tracking),
        getRun: tracking.getRun.bind(tracking),
      },
    });
    await expect(runHousekeeping(deps, 'every15m')).rejects.toThrow('index down');
    expect((await read(due)).ackState).toBe('overdue');
    expect(world.lines).toContainEqual(
      expect.objectContaining({ level: 'error', message: 'housekeeping.leases_failed' }),
    );
  });

  it('CR-035 AC14 one 15-minute run re-sends a stale queued item, emits QueuedResent and logs housekeeping.queued_swept', async () => {
    const lost = await newFile(world);
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
    const sent: Sent[] = [];
    expect(await runHousekeeping(housekeepingDeps(world, sent), 'every15m')).toEqual({
      kind: 'every15m',
      requeued: 0,
      skipped: 0,
      unroutable: 0,
      queuedResent: 1,
      queuedSkipped: 0,
      queuedUnroutable: 0,
      flushResent: 0,
      flushSkipped: 0,
      flushNotDue: 0,
      flushUnknown: 0,
      overdue: 0,
      schedulesSynced: 0,
      schedulesFailed: 0,
    });
    expect(sent.map((s) => [s.queue, s.job.artifactId])).toEqual([['process', lost]]);
    const emitted = world.metrics.filter((m) => 'QueuedResent' in m);
    expect(emitted).toHaveLength(1);
    expect(emitted[0]).toMatchObject({ QueuedResent: 1 });
    // No artifact or tenant dimension.
    expect(emitted[0]).not.toHaveProperty('tenantId');
    expect(emitted[0]).not.toHaveProperty('artifactId');
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.queued_swept', resent: 1 }),
    );
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.done', queuedResent: 1, failed: 0 }),
    );
  });

  it('CR-035 AC14 the lease sweep runs before the queued sweep, so an item it requeues is not re-sent twice', async () => {
    const stuck = await newFile(world);
    await world.adapters.tracking.takeLease(TENANT, stuck, { stage: 'received' }, LEASE_SECONDS);
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
    const sent: Sent[] = [];
    expect(await runHousekeeping(housekeepingDeps(world, sent), 'every15m')).toMatchObject({
      requeued: 1,
      queuedResent: 0,
    });
    expect(sent.map((s) => s.job.artifactId)).toEqual([stuck]);
  });

  it('CR-035 AC14 each sweep runs when another fails; the first error is thrown after all three', async () => {
    const lost = await newFile(world);
    const due = await awaitingAck(60_000);
    world.adapters.clock.advanceSeconds(STALE_QUEUED_SECONDS + 1);
    const { tracking } = world.adapters;
    const bound = {
      listExpiredLeases: tracking.listExpiredLeases.bind(tracking),
      listStaleQueued: tracking.listStaleQueued.bind(tracking),
      transitionStatus: tracking.transitionStatus.bind(tracking),
      takeLease: tracking.takeLease.bind(tracking),
      listAckDue: tracking.listAckDue.bind(tracking),
      updateAckState: tracking.updateAckState.bind(tracking),
      appendEvents: tracking.appendEvents.bind(tracking),
      listStaleMergeFiles: tracking.listStaleMergeFiles.bind(tracking),
      getArtifact: tracking.getArtifact.bind(tracking),
      listEvents: tracking.listEvents.bind(tracking),
      getMergeBatch: tracking.getMergeBatch.bind(tracking),
      getRun: tracking.getRun.bind(tracking),
    };
    // The lease sweep fails: the queued and overdue sweeps still run.
    const sent: Sent[] = [];
    const leasesDown = housekeepingDeps(world, sent, {
      tracking: {
        ...bound,
        listExpiredLeases: async () => {
          throw new Error('GSI3 down');
        },
      },
    });
    await expect(runHousekeeping(leasesDown, 'every15m')).rejects.toThrow('GSI3 down');
    expect(sent.map((s) => s.job.artifactId)).toEqual([lost]);
    expect((await read(due)).ackState).toBe('overdue');
    expect(world.metrics).toContainEqual(expect.objectContaining({ QueuedResent: 1 }));

    // The queued sweep fails: the overdue sweep still runs, and QueuedResent is 0.
    const other = await awaitingAck(60_000);
    world.adapters.clock.advanceSeconds(120);
    const queuedDown = housekeepingDeps(world, [], {
      tracking: {
        ...bound,
        listStaleQueued: async () => {
          throw new Error('GSI5 down');
        },
      },
    });
    await expect(runHousekeeping(queuedDown, 'every15m')).rejects.toThrow('GSI5 down');
    expect((await read(other)).ackState).toBe('overdue');
    expect(world.lines).toContainEqual(
      expect.objectContaining({ level: 'error', message: 'housekeeping.queued_failed' }),
    );
    expect(world.lines).toContainEqual(
      expect.objectContaining({ message: 'housekeeping.done', failed: 1, overdue: 1 }),
    );
    expect(world.metrics.filter((m) => 'QueuedResent' in m).map((m) => m.QueuedResent)).toEqual([
      1, 0,
    ]);

    // Both fail: the first error is thrown.
    const bothDown = housekeepingDeps(world, [], {
      tracking: {
        ...bound,
        listExpiredLeases: async () => {
          throw new Error('GSI3 down');
        },
        listStaleQueued: async () => {
          throw new Error('GSI5 down');
        },
      },
    });
    await expect(runHousekeeping(bothDown, 'every15m')).rejects.toThrow('GSI3 down');
  });

  it('CR-035 AC13 the pass takes its age-limit override', async () => {
    await newFile(world);
    world.adapters.clock.advanceSeconds(120);
    expect(
      await runHousekeeping(housekeepingDeps(world, [], { staleQueuedSeconds: 60 }), 'every15m'),
    ).toMatchObject({ queuedResent: 1 });
  });

  it('REQ-ENG-005 AC3 an unknown kind is rejected', async () => {
    await expect(
      runHousekeeping(housekeepingDeps(world), 'hourly' as HousekeepingKind),
    ).rejects.toMatchObject({ code: 'CONFIG_INVALID' });
  });
});

describe('daily', () => {
  it('REQ-BLOB-003 Q-257 AC5 the daily job logs its retention counts and deletes nothing', async () => {
    const { tracking, blobs, clock } = world.adapters;
    const file = await newFile(world);
    const key = `t/${TENANT}/raw/2026/12/23/${file}`;
    await blobs.put(key, Buffer.from('payload'), {
      tenantId: TENANT,
      artifactId: file,
      contentType: 'text/plain',
    });
    const due = await awaitingAck(60_000);
    clock.advanceSeconds(LEASE_SECONDS + 1);
    const stuck = await newFile(world);
    await tracking.takeLease(TENANT, stuck, { stage: 'received' }, 1);
    clock.advanceSeconds(2);

    const asked: { name: string; cutoff: string }[] = [];
    const probe = (name: string, window: RetentionProbe['window'], count: number) => ({
      name,
      window,
      count: async (cutoff: Date) => {
        asked.push({ name, cutoff: cutoff.toISOString() });
        return count;
      },
    });
    const sent: Sent[] = [];
    const deps = housekeepingDeps(world, sent, {
      retentionProbes: [
        probe('s3.payloads', 'payloads', 12),
        probe('dynamodb.metadata', 'metadata', 3),
        {
          name: 'index.monthly',
          window: 'metadata',
          count: async () => {
            throw new Error('cluster busy');
          },
        },
      ],
    });
    const now = clock.now().getTime();
    const payloads = new Date(now - DEFAULT_RETENTION_DAYS.payloads * DAY).toISOString();
    const metadata = new Date(now - DEFAULT_RETENTION_DAYS.metadata * DAY).toISOString();

    const result = await runHousekeeping(deps, 'daily');
    expect(result).toEqual({
      kind: 'daily',
      cutoffs: { payloads, metadata },
      counts: { 's3.payloads': 12, 'dynamodb.metadata': 3 },
      failed: ['index.monthly'],
    });
    expect(asked).toEqual([
      { name: 's3.payloads', cutoff: payloads },
      { name: 'dynamodb.metadata', cutoff: metadata },
    ]);
    expect(world.lines).toContainEqual(
      expect.objectContaining({ level: 'info', message: 'housekeeping.retention', ...result }),
    );
    expect(world.lines).toContainEqual(
      expect.objectContaining({
        level: 'error',
        message: 'housekeeping.retention_probe_failed',
        probe: 'index.monthly',
      }),
    );

    // Nothing deleted, moved or sent: the daily pass only reads.
    expect(await read(file)).toMatchObject({ status: 'queued', version: 1 });
    expect(await read(due)).toMatchObject({ ackState: 'expected' });
    expect((await read(stuck)).status).toBe('processing');
    expect((await blobs.get(key)).readable).toBe(true);
    expect(sent).toEqual([]);
  });

  it('REQ-BLOB-003 AC5 without probes the daily job logs its cut-offs only', async () => {
    const result = await runHousekeeping(housekeepingDeps(world), 'daily');
    expect(result).toMatchObject({ kind: 'daily', counts: {}, failed: [] });
  });
});
