import { MessagePort } from 'node:worker_threads';
import type { ScriptBundle, ScriptSession } from '@spur/ports';
import {
  DEFAULT_SCRIPT_LIMITS,
  expectSpurError,
  fakeScriptHost,
  scriptInput,
} from '@spur/ports/contract';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createQuickJsRuntime } from '../../src/index.ts';
import {
  createQuickJsRuntimeForTests,
  MAX_STACK_BYTES,
  WORKER_STACK_FACTOR,
  workerCounts,
} from '../../src/sandbox/runtime.ts';

// WP-529 review: the host's handling of a worker that fails to start, dies mid-run or breaks the
// message protocol, driven through a stand-in worker (fixtures/workers/fake-worker.mjs).

const FAKE = new URL('../fixtures/workers/fake-worker.mjs', import.meta.url);

const sessions: ScriptSession[] = [];
afterEach(async () => {
  await Promise.all(sessions.splice(0).map((s) => s.close()));
});

const openFake = async (prelude = 'normal') => {
  const session = await createQuickJsRuntimeForTests({ prelude }, { workerUrl: FAKE }).open(
    DEFAULT_SCRIPT_LIMITS,
  );
  sessions.push(session);
  return session;
};

const bundle = (compiledJs: string): ScriptBundle => ({
  kind: 'mapping',
  mappingVersionId: '0190a000-0000-7000-8000-0000000000b1',
  compiledJs,
  sourceMap: '',
  sdkVersion: '0.0.0',
  sourceHash: 'x',
});

/** Handles that would show a worker or port left behind. */
const threadHandles = () =>
  process.getActiveResourcesInfo().filter((r) => r === 'MessagePort' || r === 'Worker').length;

const expectNextRunOk = async (session: ScriptSession) => {
  const result = await session.run(bundle('OK'), scriptInput(), fakeScriptHost());
  expect(result.outcome).toEqual({ kind: 'ok' });
};

describe('WP-529 worker failures', () => {
  it('REQ-SCR-003 Q-252 MAX_STACK_BYTES is 4 MB and open() accepts it', async () => {
    expect(MAX_STACK_BYTES).toBe(4 * 1024 * 1024);
    const atCap = await createQuickJsRuntime().open({
      ...DEFAULT_SCRIPT_LIMITS,
      stackBytes: MAX_STACK_BYTES,
    });
    sessions.push(atCap);
  });

  it('REQ-SCR-003 REQ-CON-003 Q-252 AC1 open() refuses stackBytes of 8 MB and 4 MB plus one byte with CONFIG_INVALID before any worker starts', async () => {
    const before = { counts: workerCounts(), handles: threadHandles() };
    for (const stackBytes of [8 * 1024 * 1024, 4 * 1024 * 1024 + 1, 2 ** 40]) {
      const error = await createQuickJsRuntime()
        .open({ ...DEFAULT_SCRIPT_LIMITS, stackBytes })
        .then(
          () => undefined,
          (e: unknown) => e as { name: string; code: string; message: string },
        );
      expect(error, String(stackBytes)).toMatchObject({
        name: 'SpurError',
        code: 'CONFIG_INVALID',
      });
      expect(error?.message, String(stackBytes)).toMatch(/stackBytes/);
    }
    expect(workerCounts()).toEqual(before.counts);
    expect(threadHandles()).toBe(before.handles);
  });

  it('REQ-SCR-002 a thread Node cannot create gives SpurError INTERNAL and leaves nothing behind', async () => {
    const before = { counts: workerCounts(), handles: threadHandles() };
    // The stack the review reproduced with stackBytes 2 ** 40 (ERR_WORKER_INIT_FAILED).
    const error = await createQuickJsRuntimeForTests(
      {},
      { workerStackMb: 2 ** 20 * WORKER_STACK_FACTOR },
    )
      .open(DEFAULT_SCRIPT_LIMITS)
      .then(
        () => undefined,
        (e: unknown) => e as { name: string; code: string; message: string; cause: unknown },
      );
    expect(error).toMatchObject({ name: 'SpurError', code: 'INTERNAL' });
    expect(error?.message).toBe('The script worker failed to start');
    expect(error?.cause).toBeInstanceOf(Error);
    expect(workerCounts()).toEqual(before.counts);
    expect(threadHandles()).toBe(before.handles);
  });

  it('REQ-SCR-002 a worker that throws, exits or sends the wrong first message fails open() with INTERNAL', async () => {
    const before = { live: workerCounts().live, handles: threadHandles() };
    for (const mode of ['start-throws', 'start-exits', 'start-wrong']) {
      const error = await openFake(mode).then(
        () => undefined,
        (e: unknown) => e as { code: string; cause: Error },
      );
      expect(error, mode).toMatchObject({ code: 'INTERNAL' });
      expect(error?.cause, mode).toBeInstanceOf(Error);
      expect(workerCounts().live, mode).toBe(before.live);
      expect(threadHandles(), mode).toBe(before.handles);
    }
  });

  it('REQ-SCR-004 a worker that dies mid-run gives INTERNAL and the session runs its next document', async () => {
    const session = await openFake();
    await expectNextRunOk(session);
    const { live } = workerCounts();
    for (const marker of ['EXIT', 'THROW']) {
      const started = workerCounts().started;
      await expectSpurError(
        session.run(bundle(marker), scriptInput(), fakeScriptHost()),
        'INTERNAL',
      );
      // The run does not wait for the dead worker's exit; it follows.
      await vi.waitFor(() => expect(workerCounts().live, marker).toBe(live - 1));
      await expectNextRunOk(session);
      expect(workerCounts(), marker).toEqual({ started: started + 1, live });
    }
  });

  it('REQ-CON-003 a malformed, misaddressed, empty or stale worker message gives INTERNAL and replaces the worker', async () => {
    const session = await openFake();
    await expectNextRunOk(session);
    for (const marker of ['MALFORMED', 'WRONG_ID', 'EMPTY']) {
      const started = workerCounts().started;
      await expectSpurError(
        session.run(bundle(marker), scriptInput(), fakeScriptHost()),
        'INTERNAL',
      );
      await expectNextRunOk(session);
      expect(workerCounts().started, marker).toBe(started + 1);
    }
    // A message that arrives after its run has ended is ignored.
    const started = workerCounts().started;
    const duplicated = await session.run(bundle('DUPLICATE'), scriptInput(), fakeScriptHost());
    expect(duplicated.outcome).toEqual({ kind: 'ok' });
    await new Promise((resolve) => setTimeout(resolve, 100));
    await expectNextRunOk(session);
    expect(workerCounts().started).toBe(started);
  });

  it('REQ-SCR-004 a retired worker that exits late does not end the next run', async () => {
    const session = await openFake();
    await expectNextRunOk(session);
    const started = performance.now();
    await expectSpurError(
      session.run(bundle('STUCK'), scriptInput(), fakeScriptHost()),
      'INTERNAL',
    );
    // The result does not wait for the stuck thread to exit.
    expect(performance.now() - started).toBeLessThan(400);
    const live = workerCounts().live;
    // The stuck worker exits about 400 ms later, while this run is still in progress on its
    // replacement; that exit belongs to the retired worker, not to this run.
    const slow = await session.run(bundle('SLOW'), scriptInput(), fakeScriptHost());
    expect(slow.outcome).toEqual({ kind: 'ok' });
    expect(workerCounts().live).toBe(live);
  });

  it('REQ-SCR-004 a host read still in flight when the worker dies is never answered', async () => {
    // Kills only happen outside awaited host reads, so the in-flight case is a worker that dies.
    const host = fakeScriptHost();
    let reads = 0;
    let finishRead: () => void = () => {};
    host.state.get = () => {
      reads += 1;
      return new Promise((resolve) => {
        finishRead = () => resolve(null);
      });
    };
    const session = await openFake();
    await expectSpurError(session.run(bundle('EXIT_DURING_READ'), scriptInput(), host), 'INTERNAL');
    const posted = vi.spyOn(MessagePort.prototype, 'postMessage');
    try {
      finishRead();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(posted).not.toHaveBeenCalled();
    } finally {
      posted.mockRestore();
    }
    expect(reads).toBe(1);
    await expectNextRunOk(session);
  });
});
