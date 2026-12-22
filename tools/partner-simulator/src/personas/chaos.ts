import type { ChaosConfig, ChaosScenario } from '../config.ts';
import { type SimContext, scenario } from '../context.ts';
import { type GeneratedEdifact, ordersD96a } from '../documents.ts';
import {
  buildContrl,
  CONTRL_ACCEPTED,
  CONTRL_REJECTED,
  type EdifactEnvelope,
  edifactShapeProblems,
  sniffEdifact,
} from '../edifact.ts';
import type { FaultPlan } from '../fault-proxy.ts';
import { SeededRandom } from '../random.ts';
import type { RemoteFolder } from '../remote.ts';
import type { ScenarioResult, Symptom } from '../report.ts';

const rng = (seed: string, label: string): SeededRandom =>
  new SeededRandom(seed).fork(`chaos/${label}`);

/**
 * The faulty documents of one run (AC5, AC6), all from the seed: an interchange with the
 * non-default separators, one file for the duplicate upload, two interchanges sharing one
 * control reference, and the large file for the flaky session.
 */
export function chaosDocuments(p: ChaosConfig, seed: string) {
  const reusedRef = rng(seed, 'reused-ref').digits(9);
  return {
    separators: ordersD96a(rng(seed, 'separators'), p.identity, p.spur, {
      separators: p.faults.separators,
      prefix: 'chaos-separators',
    }),
    duplicate: ordersD96a(rng(seed, 'duplicate'), p.identity, p.spur, {
      prefix: 'chaos-duplicate',
    }),
    reused: [0, 1].map((i) =>
      ordersD96a(rng(seed, `reused-${i}`), p.identity, p.spur, {
        ref: reusedRef,
        prefix: `chaos-reused-${i}`,
      }),
    ),
    slow: ordersD96a(rng(seed, 'slow'), p.identity, p.spur, { prefix: 'chaos-slow' }),
    flaky: ordersD96a(rng(seed, 'flaky'), p.identity, p.spur, {
      lines: p.faults.flakyFileLines,
      prefix: 'chaos-flaky',
    }),
  };
}

const bytes = (doc: GeneratedEdifact): Buffer => Buffer.from(doc.text, 'latin1');

/** YYMMDD and HHMM of the clock, for acknowledgements sent back to Spur. */
function prepared(now: number): [string, string] {
  const iso = new Date(now).toISOString();
  return [iso.slice(2, 10).replaceAll('-', ''), iso.slice(11, 16).replace(':', '')];
}

/** Interchanges from Spur in the return folder that ask for an acknowledgement. */
async function ackTargets(folder: RemoteFolder, dir: string): Promise<EdifactEnvelope[]> {
  const targets: EdifactEnvelope[] = [];
  for (const name of await folder.list(dir)) {
    const env = sniffEdifact((await folder.get(dir, name)).toString('latin1'));
    if (env !== undefined && !env.messageTypes.includes('CONTRL')) targets.push(env);
  }
  return targets;
}

interface Run {
  p: ChaosConfig;
  ctx: SimContext;
  folder: RemoteFolder;
}

type Outcome = Omit<ScenarioResult, 'scenario' | 'durationMs'>;
const done = (sent: number, mismatches: Symptom[] = []): Outcome => ({
  sent,
  expected: 0,
  received: 0,
  mismatches,
});

async function upload(folder: RemoteFolder, dir: string, doc: GeneratedEdifact): Promise<boolean> {
  try {
    await folder.put(dir, doc.name, bytes(doc));
    return true;
  } catch {
    return false;
  }
}

/** Waits for an interchange from Spur, then sends a CONTRL for it after an optional delay. */
async function acknowledge(
  run: Run,
  action: typeof CONTRL_ACCEPTED | typeof CONTRL_REJECTED,
  delayMs: number,
): Promise<Outcome> {
  const { p, ctx, folder } = run;
  const deadline = ctx.clock.now() + p.timing.responseTimeoutSeconds * 1000;
  let targets = await ackTargets(folder, p.channel.returnDir);
  while (targets.length === 0 && ctx.clock.now() < deadline) {
    await ctx.clock.sleep(p.timing.pollIntervalMs);
    targets = await ackTargets(folder, p.channel.returnDir);
  }
  // The rejecting acknowledgement takes the second interchange when there is one.
  const target = action === CONTRL_REJECTED ? (targets[1] ?? targets[0]) : targets[0];
  if (target === undefined) return done(0, ['nothing to acknowledge']);
  await ctx.clock.sleep(delayMs);
  const r = rng(ctx.seed, `ack-${action}`);
  const text = buildContrl({
    from: [p.identity.id, p.identity.qualifier],
    to: [p.spur.id, p.spur.qualifier],
    prepared: prepared(ctx.clock.now()),
    ref: r.digits(9),
    acknowledged: { ref: target.ref, sender: [target.sender], recipient: [target.recipient] },
    action,
  });
  const name = `chaos-contrl-${action === CONTRL_REJECTED ? 'rejecting' : 'late'}-${target.ref}.edi`;
  try {
    await folder.put(p.channel.uploadDir, name, Buffer.from(text, 'latin1'));
    return done(1);
  } catch {
    return done(0, ['sftp upload failed']);
  }
}

/** One upload through the fault proxy; reports whether the session failed and how long it took. */
async function throughProxy(
  run: Run,
  plan: (connection: number) => FaultPlan,
  attempts: readonly GeneratedEdifact[],
): Promise<{ results: boolean[]; dropped: number; elapsedMs: number }> {
  const { p, ctx } = run;
  const proxy = await ctx.startProxy({
    target: { host: ctx.sftp.host, port: ctx.sftp.port },
    plan,
  });
  const start = ctx.clock.now();
  const results: boolean[] = [];
  try {
    for (const doc of attempts) {
      let session: RemoteFolder | undefined;
      try {
        session = await ctx.openSftp({ ...ctx.sftp, host: proxy.host, port: proxy.port });
        await session.put(p.channel.uploadDir, doc.name, bytes(doc));
        results.push(true);
      } catch {
        results.push(false);
      } finally {
        await session?.close();
      }
    }
    return { results, dropped: proxy.dropped, elapsedMs: ctx.clock.now() - start };
  } finally {
    await proxy.close();
  }
}

async function runScenario(run: Run, name: ChaosScenario): Promise<Outcome> {
  const { p, ctx, folder } = run;
  const docs = chaosDocuments(p, ctx.seed);
  const dir = p.channel.uploadDir;
  switch (name) {
    case 'non-default-separators': {
      if (edifactShapeProblems(docs.separators.text).length > 0)
        return done(0, ['fault not produced']);
      return (await upload(folder, dir, docs.separators))
        ? done(1)
        : done(0, ['sftp upload failed']);
    }
    case 'duplicate-file': {
      if (!(await upload(folder, dir, docs.duplicate))) return done(0, ['sftp upload failed']);
      await ctx.clock.sleep(p.faults.duplicateGapMs);
      return (await upload(folder, dir, docs.duplicate))
        ? done(2)
        : done(1, ['sftp upload failed']);
    }
    case 'reused-control-number': {
      let sent = 0;
      for (const doc of docs.reused) if (await upload(folder, dir, doc)) sent += 1;
      return done(sent, sent === 2 ? [] : ['sftp upload failed']);
    }
    case 'late-ack':
      return acknowledge(run, CONTRL_ACCEPTED, p.faults.ackDelaySeconds * 1000);
    case 'rejecting-ack':
      return acknowledge(run, CONTRL_REJECTED, 0);
    case 'slow-sftp': {
      const { latencyMs, bytesPerSecond } = p.faults;
      const r = await throughProxy(run, () => ({ latencyMs, bytesPerSecond }), [docs.slow]);
      if (!r.results[0]) return done(0, ['sftp upload failed']);
      return done(1, r.elapsedMs >= latencyMs ? [] : ['fault not produced']);
    }
    case 'flaky-sftp': {
      const { latencyMs, dropAfterBytes } = p.faults;
      // The first session drops mid-transfer; the partner retries on a fresh one, as real ones do.
      const r = await throughProxy(
        run,
        (connection) => (connection === 0 ? { dropAfterBytes } : { latencyMs }),
        [docs.flaky, docs.flaky],
      );
      const mismatches: Symptom[] = [];
      if (r.results[0] || r.dropped === 0) mismatches.push('fault not produced');
      if (!r.results[1]) mismatches.push('sftp upload failed');
      return done(r.results[1] ? 1 : 0, mismatches);
    }
  }
}

/** Chaos Partner: each configured fault, over SFTP and through the fault proxy (AC5). */
export async function runChaos(p: ChaosConfig, ctx: SimContext): Promise<ScenarioResult[]> {
  let folder: RemoteFolder;
  try {
    folder = await ctx.openSftp(ctx.sftp);
  } catch {
    return p.scenarios.map((s) => scenario(ctx.clock, s)(done(0, ['sftp upload failed'])));
  }
  try {
    const results: ScenarioResult[] = [];
    for (const name of p.scenarios) {
      const finish = scenario(ctx.clock, name);
      results.push(finish(await runScenario({ p, ctx, folder }, name)));
    }
    return results;
  } finally {
    await folder.close();
  }
}
