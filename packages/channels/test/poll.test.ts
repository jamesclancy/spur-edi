import { describe, expect, it } from 'vitest';
import { CHANNEL_POLL_FAILURES_METRIC, pollChannel } from '../src/poll.ts';
import type { ReceiveSink } from '../src/sink.ts';
import { createFakeInboundAdapter, readAll } from '../testing/index.ts';
import { bytes, CHANNEL_ID, inboundChannel, setup } from './helpers.ts';

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('pollChannel lease (REQ-CH-007)', () => {
  it('REQ-CH-007 of two concurrent polls exactly one runs and the other skips: lease-held', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('A'), new Date('2026-06-01T09:00:00Z'));
    const channel = inboundChannel();
    const results = await Promise.all([
      pollChannel(channel, s.deps()),
      pollChannel(channel, s.deps()),
    ]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual(['ran', 'skipped']);
    expect(results.find((r) => r.status === 'skipped')?.skippedReason).toBe('lease-held');
    expect(s.sink.received).toHaveLength(1);
  });

  it('REQ-CH-007 second poller skips while the lease is held, even mid-receive', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('A'), new Date('2026-06-01T09:00:00Z'));
    const gate = deferred();
    const entered = deferred();
    const sink: ReceiveSink = {
      async receive(...args) {
        entered.resolve();
        await gate.promise;
        return s.sink.receive(...args);
      },
    };
    const first = pollChannel(inboundChannel(), s.deps({ sink }));
    await entered.promise;
    const second = await pollChannel(inboundChannel(), s.deps({ sink }));
    expect(second).toMatchObject({ status: 'skipped', skippedReason: 'lease-held', received: 0 });
    gate.resolve();
    expect((await first).status).toBe('ran');
  });

  it('REQ-CH-007 a new poll runs after the lease expires on the test clock', async () => {
    const s = setup();
    expect(await s.state.takeLease(CHANNEL_ID, 'crashed-poller', 60)).toBe(true);
    expect((await pollChannel(inboundChannel(), s.deps())).status).toBe('skipped');
    s.clock.advanceSeconds(61);
    expect((await pollChannel(inboundChannel(), s.deps())).status).toBe('ran');
  });

  it('REQ-CH-007 renews the lease during a long poll and stops when it is lost', async () => {
    const s = setup();
    for (const n of [1, 2, 3])
      s.remote.put(`in/${n}.edi`, bytes(`${n}`), new Date('2026-06-01T09:00:00Z'));
    let calls = 0;
    const slowSink: ReceiveSink = {
      async receive(...args) {
        calls++;
        s.clock.advanceSeconds(40);
        return s.sink.receive(...args);
      },
    };
    const renewed = await pollChannel(
      inboundChannel({ maxConcurrency: 1 }),
      s.deps({ sink: slowSink, leaseSeconds: 60 }),
    );
    expect(renewed).toMatchObject({ status: 'ran', received: 3, failed: 0 });

    const t = setup();
    for (const n of [1, 2])
      t.remote.put(`in/${n}.edi`, bytes(`${n}`), new Date('2026-06-01T09:00:00Z'));
    const stealingSink: ReceiveSink = {
      async receive(...args) {
        t.clock.advanceSeconds(61);
        await t.state.takeLease(CHANNEL_ID, 'thief', 60);
        return t.sink.receive(...args);
      },
    };
    const lost = await pollChannel(
      inboundChannel({ maxConcurrency: 1 }),
      t.deps({ sink: stealingSink, leaseSeconds: 60 }),
    );
    expect(lost).toMatchObject({ received: 1, errorCode: 'CONFLICT' });
    expect(calls).toBe(3);
  });
});

describe('pollChannel files still being written (REQ-CH-002)', () => {
  it('REQ-CH-002 a file whose size changed is skipped, then received once stable', async () => {
    const s = setup();
    s.remote.put('in/growing.edi', bytes("UNA:+.? 'UNB"));
    const first = await pollChannel(inboundChannel(), s.deps());
    expect(first).toMatchObject({ received: 0, skipped: { unstable: 1 } });
    s.clock.advanceSeconds(10);
    s.remote.append('in/growing.edi', bytes('+UNOC:3'));
    const second = await pollChannel(inboundChannel(), s.deps());
    expect(second).toMatchObject({ received: 0, skipped: { unstable: 1 } });
    s.clock.advanceSeconds(10);
    const third = await pollChannel(inboundChannel(), s.deps());
    expect(third).toMatchObject({ received: 1, skipped: { unstable: 0 } });
    const blob = await readAll(await s.blobs.get(s.sink.received[0]?.blobKey ?? ''));
    expect(new TextDecoder().decode(blob)).toBe("UNA:+.? 'UNB+UNOC:3");
  });

  it('REQ-CH-002 a file older than minAgeSeconds is received on first sight', async () => {
    const s = setup();
    s.remote.put('in/old.edi', bytes('old'), new Date(s.clock.now().getTime() - 120_000));
    s.remote.put('in/young.edi', bytes('young'), new Date(s.clock.now().getTime() - 30_000));
    const result = await pollChannel(inboundChannel({ minAgeSeconds: 60 }), s.deps());
    expect(result).toMatchObject({ received: 1, skipped: { unstable: 1 } });
    expect(s.sink.received.map((r) => r.filename)).toEqual(['old.edi']);
  });

  it('REQ-CH-002 a file without a modified time waits for a second listing', async () => {
    const s = setup();
    const adapter = createFakeInboundAdapter(s.remote, { type: 'nomtime' });
    const poll = adapter.poll;
    s.registry.registerInbound({
      ...adapter,
      async *poll(ctx, settings, secrets) {
        for await (const file of poll?.(ctx, settings, secrets) ?? []) {
          const { modifiedAt: _drop, ...rest } = file;
          yield rest;
        }
      },
    });
    s.remote.put('in/x.edi', bytes('x'));
    const channel = { ...inboundChannel({ minAgeSeconds: 0 }), type: 'nomtime' };
    expect(await pollChannel(channel, s.deps())).toMatchObject({
      received: 0,
      skipped: { unstable: 1 },
    });
    expect(await pollChannel(channel, s.deps())).toMatchObject({ received: 1 });
  });
});

describe('pollChannel post-actions (REQ-CH-002, NFR-08)', () => {
  it('REQ-CH-002 the post-action runs only after sink.receive resolves', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('A'), new Date('2026-06-01T09:00:00Z'));
    const seen: string[] = [];
    const sink: ReceiveSink = {
      async receive(...args) {
        seen.push(`receive-start:${s.remote.files.has('in/a.edi')}`);
        const result = await s.sink.receive(...args);
        seen.push(`receive-done:${s.remote.files.has('in/a.edi')}:${s.remote.log.length}`);
        return result;
      },
    };
    const result = await pollChannel(inboundChannel({ postAction: 'delete' }), s.deps({ sink }));
    expect(result).toMatchObject({ received: 1, failed: 0 });
    expect(seen).toEqual(['receive-start:true', 'receive-done:true:0']);
    expect(s.remote.log).toEqual([{ op: 'delete', path: 'in/a.edi' }]);
  });

  it('NFR-08 when receive rejects the remote file is unchanged and the poll records a failure', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('A'), new Date('2026-06-01T09:00:00Z'));
    const before = s.remote.read('in/a.edi');
    s.sink.failNext = new Error('blob store down');
    const result = await pollChannel(inboundChannel({ postAction: 'delete' }), s.deps());
    expect(result).toMatchObject({ received: 0, failed: 1, errorCode: 'INTERNAL' });
    expect(result.health?.consecutiveFailures).toBe(1);
    expect(s.remote.read('in/a.edi')).toEqual(before);
    expect(s.remote.log).toEqual([]);
    // The next poll picks the file up without waiting for it to age again.
    const retry = await pollChannel(
      inboundChannel({ postAction: 'delete', minAgeSeconds: 3600 }),
      s.deps(),
    );
    expect(retry).toMatchObject({ received: 1, failed: 0 });
    expect(s.remote.files.has('in/a.edi')).toBe(false);
  });

  it('REQ-CH-002 post-action move moves the file after the store', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('A'), new Date('2026-06-01T09:00:00Z'));
    await pollChannel(inboundChannel({ postAction: 'move', moveTo: 'done' }), s.deps());
    expect(s.remote.list('done')).toEqual(['done/a.edi']);
    expect(s.remote.list('in')).toEqual([]);
  });

  it('REQ-CH-002 a failed post-action counts as a failure and leaves the file', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('A'), new Date('2026-06-01T09:00:00Z'));
    const adapter = createFakeInboundAdapter(s.remote, { type: 'badpost' });
    s.registry.registerInbound({
      ...adapter,
      afterStore: async () => {
        throw Object.assign(new Error('reset'), { code: 'ECONNRESET' });
      },
    });
    const result = await pollChannel(
      { ...inboundChannel({ postAction: 'delete' }), type: 'badpost' },
      s.deps(),
    );
    expect(result).toMatchObject({ received: 1, failed: 1, errorCode: 'CHANNEL_UNREACHABLE' });
    expect(s.remote.files.has('in/a.edi')).toBe(true);
  });

  it('REQ-CH-002 a received file left with leave is not received again until replaced (Q-049)', async () => {
    const s = setup();
    const old = new Date('2026-06-01T09:00:00Z');
    s.remote.put('in/a.edi', bytes('first'), old);
    const channel = inboundChannel({ postAction: 'leave' });
    expect(await pollChannel(channel, s.deps())).toMatchObject({ received: 1 });
    expect(await pollChannel(channel, s.deps())).toMatchObject({
      received: 0,
      skipped: { remembered: 1 },
    });
    s.remote.put('in/a.edi', bytes('second, longer'), old);
    s.clock.advanceSeconds(120);
    expect(await pollChannel(channel, s.deps())).toMatchObject({ received: 1 });
    s.remote.put('in/a.edi', bytes('third, longer!'), new Date('2026-06-01T09:30:00Z'));
    expect(await pollChannel(channel, s.deps())).toMatchObject({ received: 1 });
    expect(await pollChannel(channel, s.deps())).toMatchObject({ received: 0 });
    expect(s.sink.received.map((r) => r.filename)).toEqual(['a.edi', 'a.edi', 'a.edi']);
    expect(s.remote.files.has('in/a.edi')).toBe(true);
  });
});

describe('pollChannel health (REQ-CH-011)', () => {
  it('REQ-CH-011 three failed polls count 3 and emit ChannelPollFailures each time; a success resets', async () => {
    const s = setup();
    s.remote.failure = 'unreachable';
    const counts: number[] = [];
    for (let i = 0; i < 3; i++) {
      const result = await pollChannel(inboundChannel(), s.deps());
      expect(result.errorCode).toBe('CHANNEL_UNREACHABLE');
      counts.push(result.health?.consecutiveFailures ?? -1);
      s.clock.advanceSeconds(60);
    }
    expect(counts).toEqual([1, 2, 3]);
    expect(s.logger.metrics).toEqual(
      Array.from({ length: 3 }, () => ({
        name: CHANNEL_POLL_FAILURES_METRIC,
        value: 1,
        dimensions: { channelType: 'fake' },
      })),
    );
    expect((await s.state.getHealth(CHANNEL_ID)).consecutiveFailures).toBe(3);
    s.remote.failure = null;
    const ok = await pollChannel(inboundChannel(), s.deps());
    expect(ok.health).toMatchObject({
      consecutiveFailures: 0,
      lastSuccessAt: s.clock.now().toISOString(),
      lastErrorCode: 'CHANNEL_UNREACHABLE',
    });
    expect(s.logger.metrics).toHaveLength(3);
  });

  it('REQ-CH-011 configuration failures are poll failures too', async () => {
    const s = setup();
    const { poll: _none, ...pushOnly } = createFakeInboundAdapter(s.remote, { type: 'push' });
    s.registry.registerInbound(pushOnly);
    const push = await pollChannel({ ...inboundChannel(), type: 'push' }, s.deps());
    expect(push).toMatchObject({ status: 'ran', errorCode: 'CONFIG_INVALID' });
    const bad = await pollChannel(inboundChannel({ maxConcurrency: 0 }), s.deps());
    expect(bad.errorCode).toBe('CONFIG_INVALID');
    expect(s.logger.metrics).toHaveLength(2);
  });
});

describe('pollChannel filters and limits (REQ-CH-002, REQ-CH-007)', () => {
  const old = new Date('2026-06-01T09:00:00Z');

  it('REQ-CH-002 filters names by glob and by regex', async () => {
    const s = setup();
    for (const name of ['a.edi', 'b.EDI', 'c.txt']) s.remote.put(`in/${name}`, bytes(name), old);
    const glob = await pollChannel(
      inboundChannel({ include: { kind: 'glob', pattern: '*.edi' } }),
      s.deps(),
    );
    expect(glob).toMatchObject({ received: 1, skipped: { filtered: 2 } });
    const t = setup();
    for (const name of ['a.edi', 'b.EDI', 'c.txt']) t.remote.put(`in/${name}`, bytes(name), old);
    const regex = await pollChannel(
      inboundChannel({ include: { kind: 'regex', pattern: '\\.(edi|EDI)$' } }),
      t.deps(),
    );
    expect(regex).toMatchObject({ received: 2, skipped: { filtered: 1 } });
  });

  it('REQ-CH-007 applies maxFilesPerPoll and maxConcurrency', async () => {
    const s = setup();
    for (let n = 0; n < 7; n++) s.remote.put(`in/${n}.edi`, bytes(`${n}`), old);
    let inFlight = 0;
    let peak = 0;
    const sink: ReceiveSink = {
      async receive(...args) {
        inFlight++;
        peak = Math.max(peak, inFlight);
        await new Promise((r) => setTimeout(r, 1));
        try {
          return await s.sink.receive(...args);
        } finally {
          inFlight--;
        }
      },
    };
    const channel = inboundChannel({ maxFilesPerPoll: 5, maxConcurrency: 2, postAction: 'delete' });
    const first = await pollChannel(channel, s.deps({ sink }));
    expect(first).toMatchObject({ received: 5, skipped: { limit: 2 } });
    expect(peak).toBe(2);
    const second = await pollChannel(channel, s.deps({ sink }));
    expect(second).toMatchObject({ received: 2, skipped: { limit: 0 } });
  });

  it('REQ-CH-003 reports duplicates the sink found', async () => {
    const s = setup();
    s.remote.put('in/a.edi', bytes('same'), old);
    await pollChannel(inboundChannel({ postAction: 'delete' }), s.deps());
    s.remote.put('in/a.edi', bytes('same'), old);
    const again = await pollChannel(inboundChannel({ postAction: 'delete' }), s.deps());
    expect(again).toMatchObject({ received: 1, duplicates: 1 });
  });
});
