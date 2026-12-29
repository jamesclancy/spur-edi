import type { JobHandler, QueueName, ReceivedJob } from '@spur/ports';
import { describe, expect, it } from 'vitest';
import { gateHandlers } from '../../src/local/limit.ts';

const job = (n: number): ReceivedJob => ({
  messageId: `m${n}`,
  receiveCount: 1,
  job: {
    tenantId: '01900000-0000-7000-8000-000000000001',
    artifactId: `01900000-0000-7000-8000-00000000000${n}`,
    stage: 'received',
    attempt: 0,
    runId: '01900000-0000-7000-8000-000000000002',
    traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
  },
});

const limits: Record<QueueName, number> = {
  ingest: 1,
  process: 2,
  flush: 1,
  deliver: 3,
  large: 1,
  webhook: 1,
};

function recording() {
  let inFlight = 0;
  let peak = 0;
  const seen: string[] = [];
  const handler: JobHandler = async (batch) => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 10));
    seen.push(...batch.map((b) => b.messageId));
    inFlight -= 1;
    return batch[0]?.messageId === 'm3' ? ['m3'] : [];
  };
  return { handler, seen, peak: () => peak };
}

describe('gateHandlers (WP-310, Q-247)', () => {
  it('Q-247 runs each queue on at most its number of lanes and keeps every failure', async () => {
    const r = recording();
    const { handlers } = gateHandlers(
      {
        ingest: r.handler,
        process: r.handler,
        flush: r.handler,
        deliver: r.handler,
        large: r.handler,
        webhook: r.handler,
      },
      limits,
    );
    const failed = await handlers.process([1, 2, 3, 4, 5].map(job));
    expect(failed).toEqual(['m3']);
    expect(r.seen.sort()).toEqual(['m1', 'm2', 'm3', 'm4', 'm5']);
    expect(r.peak()).toBe(2);
  });

  it('WP-310 a closed gate starts no job and reports the rest failed for a later delivery', async () => {
    const r = recording();
    const gated = gateHandlers(
      {
        ingest: r.handler,
        process: r.handler,
        flush: r.handler,
        deliver: r.handler,
        large: r.handler,
        webhook: r.handler,
      },
      limits,
    );
    const running = gated.handlers.ingest([1, 2, 4].map(job));
    gated.close();
    expect((await running).sort()).toEqual(['m2', 'm4']);
    expect(r.seen).toEqual(['m1']);
  });

  it('WP-310 a handler that rejects fails only its own job', async () => {
    const throwing: JobHandler = async (batch) => {
      if (batch[0]?.messageId === 'm2') throw new Error('boom');
      return [];
    };
    const { handlers } = gateHandlers(
      {
        ingest: throwing,
        process: throwing,
        flush: throwing,
        deliver: throwing,
        large: throwing,
        webhook: throwing,
      },
      limits,
    );
    expect(await handlers.deliver([1, 2, 4].map(job))).toEqual(['m2']);
  });
});
