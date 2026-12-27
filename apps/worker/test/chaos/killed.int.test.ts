import { readdir } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import type { KillPoint } from './plan.ts';
import {
  type ChaosFile,
  type ChaosStack,
  chaosFiles,
  chaosStack,
  countedStatuses,
  createdIntents,
  deadLettered,
  drainJobs,
  dropFiles,
  expectedShapes,
  mixedFiles,
  outboundHashes,
  type RootOutcome,
  readJobLedger,
  readReport,
  receivesUnderKills,
  runFiles,
  type StackOptions,
  seeded,
  settle,
  settledRoots,
  shapesOf,
  sourceKills,
  startWorker,
  unsettled,
  writeBudget,
} from './support.ts';

// WP-608b AC2 and AC3 on the compose stack: the worker process is killed with SIGKILL at points of
// each stage and started again, with its clock moved past the killed process's leases, so the
// stuck-lease sweep and the queued safety net repair what the kill left (REQ-ENG-005, Q-257).
// One file is dropped per round, so each kill point has work in flight. Merge `per-run`, so the
// flush stage runs too. Two receive paths: the folder watch (`localdir/watch.ts`) and the
// scheduled poll (`poll.ts`, the path of AWS ingest). Small and short by default (SPEC-Q-861).

type Point = { stage: string; point: KillPoint };

/** After the receive commit, before the source delete: a restart receives the file again. */
const SOURCE_DELETE: Point = { stage: 'ingest', point: { at: 'source', when: 'delete' } };

/** Kill points by stage on the watch path: receive (ingest), process, flush and deliver. */
const POINTS: Point[] = [
  { stage: 'ingest', point: { at: 'store', when: 'before' } },
  { stage: 'ingest', point: { at: 'store', when: 'after' } },
  SOURCE_DELETE,
  { stage: 'process', point: { at: 'lease', stage: 'received' } },
  { stage: 'process', point: { at: 'send', queue: 'flush' } },
  { stage: 'process', point: { at: 'complete', stage: 'received' } },
  { stage: 'flush', point: { at: 'lease', stage: 'translated' } },
  { stage: 'flush', point: { at: 'send', queue: 'deliver' } },
  { stage: 'deliver', point: { at: 'lease', stage: 'enveloped' } },
  { stage: 'deliver', point: { at: 'complete', stage: 'enveloped' } },
];

/** Kill points of the receive on the scheduled-poll path, each taken twice. */
const POLL_POINTS: Point[] = [
  { stage: 'ingest', point: { at: 'store', when: 'before' } },
  { stage: 'ingest', point: { at: 'store', when: 'after' } },
  SOURCE_DELETE,
];

const PER_RUN = { kind: 'per-run' } as const;

/** Past the five-minute lease of a killed process (REQ-ENG-003) and the queued age limit. */
const RESTART_MOVE_MS = 10 * 60_000;

const keyOf = (p: KillPoint) => JSON.stringify(p);

interface KillRun {
  outcomes: RootOutcome[];
  /** The kill points that stopped a process, by `keyOf`. */
  trapped: Set<string>;
  /** Re-run allowance (Q-860): per kill, the budget of the largest file in flight. */
  rerunAllowance: number;
  /** The pids of the processes killed at their kill point (SPEC-Q-874). */
  killed: Set<number>;
}

/** Resolves once the inbound folder is empty or `stopped()` holds; gives up after 60 s. */
async function inboundEmpty(stack: ChaosStack, stopped: () => boolean): Promise<void> {
  const until = Date.now() + 60_000;
  while (Date.now() < until && !stopped()) {
    if ((await readdir(stack.inbound)).length === 0) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/**
 * One round per kill point, in a seeded order so each kill finds the leftovers of the kills
 * before: a process with the kill point, one file dropped, killed at the point the moment it
 * stops there; then a last process, never killed, finishes what the kills left.
 *
 * A round drops its file only once the restarted process has received the files a kill left in
 * the folder, so a kill rarely stops a second file's receive part way through. The engine no longer
 * needs this (Q-862 is fixed in WP-608e, with memory-world tests), but rounds without the wait were
 * flaky in WP-608e's runs: one run left a dead-lettered job (SPEC-Q-874). A round whose process
 * stops on a leftover drops nothing; its file goes to a later round or to the last process.
 */
async function killRounds(
  stack: ChaosStack,
  files: readonly ChaosFile[],
  points: readonly Point[],
  seed: number,
): Promise<KillRun> {
  const { tracking } = stack.runtime.adapters;
  const random = seeded(seed);
  const trapped = new Set<string>();
  const killed = new Set<number>();
  const dropped: ChaosFile[] = [];
  let rerunAllowance = 0;
  let clockOffsetMs = 0;
  const order = points.map((p) => ({ ...p, key: random() })).sort((a, b) => a.key - b.key);
  for (const { point } of order) {
    const worker = await startWorker(stack, { clockOffsetMs, kill: { point, nth: 1 } });
    let stopped = false;
    const atTrap = worker.trapped.then(() => {
      stopped = true;
      return 'trapped' as const;
    });
    await inboundEmpty(stack, () => stopped);
    const next = files[dropped.length];
    if (!stopped && next !== undefined) {
      await dropFiles(stack, [next]);
      dropped.push(next);
    }
    const done = await Promise.race([
      atTrap,
      settle(worker, async () => {
        if (stopped) return 'trapped' as const;
        const { roots, removedBeforeStored } = await readReport(stack);
        // NFR-08: a file lost this way never arrives; fail now rather than at the timeout.
        if (removedBeforeStored > 0) throw new Error('An inbound file was removed before stored');
        const names = new Set(roots.map((r) => r.filename));
        if (dropped.some((f) => !names.has(f.name))) return undefined;
        return (await settledRoots(tracking, roots)) === undefined ? undefined : 'settled';
      }),
    ]);
    if (done === 'trapped') {
      // Killed where it stopped, at once: nothing else of this process runs on.
      await worker.kill();
      trapped.add(keyOf(point));
      if (worker.pid !== undefined) killed.add(worker.pid);
      rerunAllowance += Math.max(0, ...dropped.map(writeBudget));
    } else {
      await worker.stop();
    }
    clockOffsetMs = Math.max(clockOffsetMs, (await readReport(stack)).clockOffsetMs);
    clockOffsetMs += RESTART_MOVE_MS;
  }

  // A last process, never killed, finishes what the kills left and the files no round dropped.
  const last = await startWorker(stack, { clockOffsetMs });
  await dropFiles(stack, files.slice(dropped.length));
  const outcomes = await settle(last, async () => {
    const report = await readReport(stack);
    const names = new Set(report.roots.map((r) => r.filename));
    if (files.some((f) => !names.has(f.name))) return undefined;
    // A file a kill left in the folder after its receive is received again (and refused) before
    // the run ends, so the last process does not stop with it still there.
    if ((await readdir(stack.inbound)).length > 0) return undefined;
    // A receive killed inside its create still counts in its run, refused or processed (Q-862).
    return settledRoots(tracking, [...report.roots, ...(await createdIntents(tracking, report))]);
  }).catch(async (error: unknown) => {
    // What was left unsettled, for a run that times out.
    throw new Error(`${String(error)}: ${await unsettled(stack)}`);
  });
  // Every job the processes sent is answered before the last one stops (SPEC-Q-874).
  await drainJobs(last, stack, killed);
  await last.stop();
  return { outcomes, trapped, rerunAllowance, killed };
}

/**
 * Each file has one inbound file at its end state; a file received again after a kill is refused
 * as a duplicate of it (REQ-CH-003), never processed twice. Run counts are exact (CR-031): a run
 * of the scheduled poll can hold several files, so each run's counts are the sum of its files'.
 * Returns the refused re-receipts.
 */
function expectEndStates(
  files: readonly ChaosFile[],
  outcomes: RootOutcome[],
  merge: 'none' | 'per-run',
): number {
  let refused = 0;
  for (const f of files) {
    const mine = outcomes.filter((o) => o.root.filename === f.name);
    const done = mine.filter((o) => o.root.status === 'ok');
    expect(done.map(shapesOf), f.name).toEqual([expectedShapes(f.docs, merge)]);
    const [first] = done as [RootOutcome];
    for (const again of mine.filter((o) => o !== first)) {
      expect(again.root).toMatchObject({
        status: 'error',
        error: { code: 'DUPLICATE_FILE', details: { firstArtifactId: first.root.id } },
      });
      refused += 1;
    }
  }
  const runs = new Map<string, RootOutcome[]>();
  for (const o of outcomes) runs.set(o.root.runId, [...(runs.get(o.root.runId) ?? []), o]);
  for (const [runId, members] of runs) {
    const expected: Record<string, number> = { pending: 0, ok: 0, error: 0 };
    for (const o of members) {
      for (const [k, v] of Object.entries(countedStatuses(o, merge))) {
        expected[k] = (expected[k] ?? 0) + v;
      }
    }
    const [{ run }] = members as [RootOutcome];
    expect(run.counts, runId).toMatchObject(expected);
    if (members.every((o) => o.root.status === 'ok')) expect(run.status, runId).toBe('ok');
  }
  const ids = outcomes.flatMap((o) => [o.root, ...o.below].map((a) => a.id));
  expect(new Set(ids).size).toBe(ids.length);
  return refused;
}

/**
 * The stack of a kill run: queues whose `maxReceiveCount` is above the receives one message can
 * take from the run's processes, one per round and the last (SPEC-Q-874, `receivesUnderKills`).
 * With the section 4 default of 5, a job in flight at five kills reached a dead-letter queue with
 * nothing wrong in the engine (Q-874), and a dead-lettered job's run check is lost with it. The
 * raised limit only keeps kills from dead-lettering jobs; `expectEveryJobAnswered` proves that
 * every job ended.
 */
const killStack = (points: readonly Point[], options: StackOptions) =>
  chaosStack({ ...options, maxReceiveCount: receivesUnderKills(points.length + 1) });

/**
 * Every job ended (AC2, SPEC-Q-874), from the processes' report (`readJobLedger`):
 * - every job message the engine sent was answered and deleted: none is left in a queue, visible
 *   or in flight (the last process drained them before it stopped), and none is in a DLQ;
 * - no message was failed by its handler more than `ATTEMPT_LIMIT - 1` times, so no stage retried
 *   past the attempt limit, which the raised `maxReceiveCount` alone would no longer show.
 * A failure lists each message with how each of its receives ended. Every run logs the message
 * kills left unanswered most often, against the queues' limit.
 */
async function expectEveryJobAnswered(stack: ChaosStack, run: KillRun, limit: number) {
  const letters = await deadLettered(stack);
  const ledger = await readJobLedger(stack, run.killed, letters);
  const kills = await sourceKills(stack);
  // Ids, stages and counts only.
  const most = ledger.mostKilled === undefined ? 'none' : JSON.stringify(ledger.mostKilled);
  process.stderr.write(
    `chaos: most kill-ended receives of one message: ${most}; maxReceiveCount ${limit}; ` +
      `source kills ${JSON.stringify(kills)}\n`,
  );
  expect(ledger.accounts, JSON.stringify(ledger.accounts)).toEqual([]);
  expect(ledger.unanswered, JSON.stringify(ledger.unanswered)).toEqual([]);
  expect(ledger.overRetried, JSON.stringify(ledger.overRetried)).toEqual([]);
}

describe('chaos: killed workers (WP-608b)', () => {
  it('AC2 AC3 NFR-08 Q-257 REQ-ENG-005 REQ-CH-003 REQ-TRK-002 a worker killed at every kill point of every stage and restarted processes every file to its end state, removes no source before storing it, refuses re-receipts as duplicates, and stays within the write budget', async () => {
    const files = mixedFiles(6082, Math.max(POINTS.length, chaosFiles(POINTS.length)));
    const clean = await runFiles(files, { merge: PER_RUN });
    const stack = await killStack(POINTS, { merge: PER_RUN });
    const run = await killRounds(stack, files, POINTS, 6082);
    const report = await readReport(stack);

    // Every kill point stopped a process once.
    expect(run.trapped).toEqual(new Set(POINTS.map((p) => keyOf(p.point))));
    // NFR-08: every inbound file was stored before its source was removed.
    expect(report.sourcesRemoved).toBeGreaterThanOrEqual(files.length);
    expect(report.removedBeforeStored).toBe(0);
    // The kill between the receive commit and the source delete left a file received again. The
    // watch gives every receive a run of its own, so it comes back as a new root, refused.
    expect(expectEndStates(files, run.outcomes, 'per-run')).toBeGreaterThanOrEqual(1);
    const kills = await sourceKills(stack);
    expect(kills.left.length).toBeGreaterThanOrEqual(1);
    expect(kills.notReceivedAgain).toEqual([]);
    // The outbound files of a clean run of the same files: one merged file per inbound file, once.
    const outputs = await outboundHashes(stack);
    expect(outputs).toEqual(clean.outputs);
    expect([...outputs.values()]).toEqual(files.map(() => 1));
    await expectEveryJobAnswered(stack, run, receivesUnderKills(POINTS.length + 1));

    // AC3 (Q-860): a clean run's writes on this route, plus per kill the largest file in flight.
    expect(report.units).toBeLessThanOrEqual(clean.report.units + run.rerunAllowance);
  }, 900_000);

  it('AC2 NFR-08 REQ-CH-003 on the scheduled-poll path (poll.ts, merge none) a worker killed around the store and before the source delete loses no file and refuses re-receipts as duplicates', async () => {
    const points = [...POLL_POINTS, ...POLL_POINTS];
    const files = mixedFiles(6083, Math.max(points.length, chaosFiles(points.length)));
    // Merge `none`: a poll run can hold several files, and a `per-run` merge would join them.
    const stack = await killStack(points, { poll: true });
    const run = await killRounds(stack, files, points, 6083);
    const report = await readReport(stack);

    expect(run.trapped).toEqual(new Set(POLL_POINTS.map((p) => keyOf(p.point))));
    expect(report.sourcesRemoved).toBeGreaterThanOrEqual(files.length);
    expect(report.removedBeforeStored).toBe(0);
    // Each file a source-delete kill left was received again: as a new root refused as a duplicate
    // (a later poll's run), or as a repeat of its own run (the killed process's poll job delivered
    // again keeps its run, and with it the root id), which refuses nothing. Which one comes first
    // is a race, so the count of refused roots is not fixed; `expectEndStates` checks each.
    expectEndStates(files, run.outcomes, 'none');
    const kills = await sourceKills(stack);
    expect(kills.left.length).toBeGreaterThanOrEqual(1);
    expect(kills.notReceivedAgain).toEqual([]);
    // One outbound file per document, each once.
    const outputs = await outboundHashes(stack);
    const docs = files.reduce((n, f) => n + f.docs, 0);
    expect([...outputs.values()]).toEqual(Array.from({ length: docs }, () => 1));
    await expectEveryJobAnswered(stack, run, receivesUnderKills(points.length + 1));
    // Write units are not bounded here: each poll writes its channel state on a timer, so the
    // units grow with the run's length. The watch-path test holds AC3.
  }, 900_000);
});
