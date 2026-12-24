import { MessagePort } from 'node:worker_threads';
import { DEFAULT_SCRIPT_LIMITS, fakeScriptHost, mapping, scriptInput } from '@spur/ports/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import { SIGNAL_REPLY } from '../../src/sandbox/protocol.ts';
import { compileBundle } from '../sandbox-helpers.ts';

// WP-610 follow-up, seen in CI on PR #230: "The script host sent no reply to a bridge call". The
// host answers a hop by posting the reply, storing 1 in SIGNAL_REPLY and then notifying. When the
// host thread is descheduled between that store and its notify, the worker sees the 1 without
// sleeping, takes the reply, starts its next hop (stores 0, posts, waits) and only then receives
// the late notify. A wake is only a hint: the worker must wait until the flag is set, not treat
// any wake as a reply.
//
// The test makes that interleaving certain: every reply notify is repeated just before the host
// posts its next reply, while the worker is already waiting for that reply with the flag at 0.

const realNotify = Atomics.notify;
const realPostMessage = MessagePort.prototype.postMessage;
afterEach(() => {
  Atomics.notify = realNotify;
  MessagePort.prototype.postMessage = realPostMessage;
});

/** Repeats each SIGNAL_REPLY notify late: before the next message the host posts on any port. */
function lateNotifies(): { late: () => number } {
  let pending: Int32Array | undefined;
  let late = 0;
  Atomics.notify = ((array: Int32Array, index: number, count?: number) => {
    if (index === SIGNAL_REPLY) pending = array;
    return realNotify(array, index, count);
  }) as typeof Atomics.notify;
  MessagePort.prototype.postMessage = function (
    this: MessagePort,
    ...args: Parameters<MessagePort['postMessage']>
  ) {
    const stale = pending;
    pending = undefined;
    if (stale !== undefined && Atomics.load(stale, SIGNAL_REPLY) === 0) {
      // The worker has taken the earlier reply and waits for this one: wake it early.
      realNotify(stale, SIGNAL_REPLY);
      late += 1;
      // Give the woken worker time to look for a reply that is not posted yet.
      const until = performance.now() + 2;
      while (performance.now() < until) {
        // spin
      }
    }
    return realPostMessage.apply(this, args);
  };
  return { late: () => late };
}

const MANY_HOPS = mapping(`    let last = '';
    for (let i = 0; i < 200; i++) last = String(ctx.codes.lookup('uom', 'PCE')) + String(ctx.state.get<number>('ns', 'k' + i) ?? i + 1);
    const out = ctx.newDoc();
    out.add('h', { last });
    return out;`);

describe('WP-529 bridge hops', () => {
  it('REQ-SCR-003 REQ-SCR-015 a late wake from an earlier reply does not end the run with INTERNAL', async () => {
    const session = await createQuickJsRuntime().open({ ...DEFAULT_SCRIPT_LIMITS });
    try {
      const bundle = await compileBundle(MANY_HOPS);
      const { late } = lateNotifies();
      const host = fakeScriptHost({ codes: { uom: { PCE: 'EA' } }, state: [] });
      const result = await session.run(bundle, scriptInput(), host);
      expect(late()).toBeGreaterThan(0);
      expect(result.outcome).toEqual({ kind: 'ok' });
      // Every hop got its own reply: the last lookup and the 200th state read. State reads, not
      // counter calls: 200 counter calls are more side-effect items than a document may make.
      expect(result.outputs[0]?.tree).toMatchObject({ c: [{ f: { last: 'EA200' } }] });
    } finally {
      await session.close();
    }
  });
});
